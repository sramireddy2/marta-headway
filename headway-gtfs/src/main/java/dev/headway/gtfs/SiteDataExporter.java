package dev.headway.gtfs;

import com.google.common.collect.ImmutableList;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.TreeMap;
import java.util.TreeSet;

/**
 * Writes the scheduled feed out as two small JSON files the static site can load.
 *
 * <p>The hosted version of Headway has no server: a browser reads MARTA's live feed and does the
 * headway maths itself. It still needs everything this module knows - which path each trip
 * follows, which way it is going, how often the route is meant to run - and it cannot be handed a
 * 140 MB zip. So this reduces the feed to what that calculation reads and nothing else:
 *
 * <ul>
 *   <li>{@code shapes.json} - every bus route's path, thinned by {@link ShapeSimplifier}.
 *   <li>{@code timetable.json} - routes, trips and the service calendar, so the browser can repeat
 *       {@link ScheduleIndex#scheduledFor} exactly.
 * </ul>
 *
 * <p>It deliberately goes through {@link GtfsStaticLoader} rather than parsing the zip a second
 * way. MARTA's quirks - kilometres in {@code shape_dist_traveled}, leading spaces in times, hours
 * past 24 - are handled and tested there once.
 *
 * <h2>Why the numbers are delta-encoded</h2>
 *
 * Consecutive shape points differ by a few metres and consecutive trip ids by one or two, so
 * writing differences turns {@code 33748512, 33748731} into {@code 33748512, 219}. The files are
 * a quarter of the size before compression and compress better after it. Values are rounded to
 * integers <em>before</em> differencing, so rounding error never accumulates along a route.
 *
 * <pre>{@code .\mvnw.cmd -q -pl headway-gtfs compile exec:java "-Dexec.mainClass=dev.headway.gtfs.SiteDataExporter"}</pre>
 */
public final class SiteDataExporter {

    /** Bump when the JSON layout changes, so an old cached page fails loudly instead of quietly. */
    static final int FORMAT_VERSION = 1;

    /** Every dropped shape point is within this distance of the simplified path. */
    static final double SHAPE_TOLERANCE_METRES = 2.5;

    /** Degrees are written as integer millionths: about 0.11 m of latitude. */
    private static final double DEGREE_SCALE = 1_000_000.0;

    /** Distances along a route are written as integer decimetres. */
    private static final double DISTANCE_SCALE = 10.0;

    /** Timing-curve fractions are written as integer thousandths. */
    private static final int TIMING_SCALE = 1000;

    private static final int ROUTE_TYPE_BUS = 3;
    private static final DateTimeFormatter BASIC_DATE = DateTimeFormatter.BASIC_ISO_DATE;

    private SiteDataExporter() {}

    public static void main(String[] args) throws Exception {
        Path outDir = Path.of(args.length > 0 ? args[0] : "site/data");
        Path cacheDir = Path.of(args.length > 1 ? args[1] : "data/gtfs");

        try (GtfsStaticRepository repository = GtfsStaticRepository.marta(cacheDir)) {
            GtfsSnapshot snapshot = repository.snapshot();
            System.out.println("Loaded " + snapshot);
            // Bus trips only, so the second pass over stop_times keeps nothing it will not use.
            Map<String, GtfsTrip> busTrips = new HashMap<>();
            for (GtfsTrip trip : snapshot.tripsById().values()) {
                GtfsRoute route = snapshot.routeByStaticId(trip.routeId()).orElse(null);
                if (route != null && route.routeType() == ROUTE_TYPE_BUS) {
                    busTrips.put(trip.tripId(), trip);
                }
            }
            Map<String, double[]> timing =
                    TimingCurves.read(GtfsFeedDownloader.marta(cacheDir).zipPath(), busTrips);
            Result result = export(snapshot, outDir, Instant.now(), timing);
            System.out.println(result);
        }
    }

    /** What was written, for the log line and for the tests. */
    record Result(int routes, int trips, int patterns, int shapes, int pointsBefore, int pointsAfter,
            long shapesBytes, long timetableBytes) {

        @Override
        public String toString() {
            return ("Site data: %d bus routes, %d trips in %d patterns, %d shapes (%d -> %d points);"
                    + " shapes.json %d KB, timetable.json %d KB")
                    .formatted(routes, trips, patterns, shapes, pointsBefore, pointsAfter,
                            shapesBytes / 1024, timetableBytes / 1024);
        }
    }

    /** One distinct combination of route, direction, path, calendar and destination. */
    private record Pattern(int routeIndex, int directionId, String shapeId, String serviceId,
            String headsign) {}

    static Result export(GtfsSnapshot snapshot, Path outDir, Instant generatedAt) throws IOException {
        return export(snapshot, outDir, generatedAt, Map.of());
    }

    /**
     * @param timing per-path timing curves from {@link TimingCurves}; paths without one are left
     *               out of the file and the site falls back to assuming constant speed for them
     */
    static Result export(GtfsSnapshot snapshot, Path outDir, Instant generatedAt,
            Map<String, double[]> timing) throws IOException {
        Files.createDirectories(outDir);

        // ---- bus routes, in a stable human order: 1, 2, 3 ... 10, not 1, 10, 100 ...
        List<GtfsRoute> routes = new ArrayList<>();
        for (GtfsRoute route : snapshot.routesByShortName().values()) {
            if (route.routeType() == ROUTE_TYPE_BUS) {
                routes.add(route);
            }
        }
        routes.sort(Comparator.comparing((GtfsRoute r) -> leadingNumber(r.shortName()))
                .thenComparing(GtfsRoute::shortName));
        Map<String, Integer> routeIndexByStaticId = new HashMap<>();
        for (int i = 0; i < routes.size(); i++) {
            routeIndexByStaticId.put(routes.get(i).routeId(), i);
        }

        // ---- scheduled start and end of every trip the timetable could reconstruct
        Map<String, ScheduledTrip> scheduled = new HashMap<>();
        for (ImmutableList<ScheduledTrip> group : snapshot.schedule().tripsByGroup().values()) {
            for (ScheduledTrip trip : group) {
                scheduled.put(trip.tripId(), trip);
            }
        }

        // ---- trips on bus routes whose shape exists, reduced to a pattern plus two times
        List<GtfsTrip> trips = new ArrayList<>();
        for (GtfsTrip trip : snapshot.tripsById().values()) {
            if (routeIndexByStaticId.containsKey(trip.routeId())
                    && snapshot.shape(trip.shapeId()).isPresent()) {
                trips.add(trip);
            }
        }
        boolean numericIds = trips.stream().allMatch(t -> isPlainNumber(t.tripId()));
        trips.sort(numericIds
                ? Comparator.comparingLong((GtfsTrip t) -> Long.parseLong(t.tripId()))
                : Comparator.comparing(GtfsTrip::tripId));

        Map<Pattern, Integer> patternIndex = new LinkedHashMap<>();
        int[] tripPattern = new int[trips.size()];
        TreeSet<String> usedShapes = new TreeSet<>();
        for (int i = 0; i < trips.size(); i++) {
            GtfsTrip trip = trips.get(i);
            Pattern pattern = new Pattern(routeIndexByStaticId.get(trip.routeId()),
                    trip.directionId(), trip.shapeId(),
                    trip.serviceId() == null ? "" : trip.serviceId(),
                    trip.headsign() == null ? "" : trip.headsign());
            Integer index = patternIndex.get(pattern);
            if (index == null) {
                index = patternIndex.size();
                patternIndex.put(pattern, index);
            }
            tripPattern[i] = index;
            usedShapes.add(trip.shapeId());
        }

        // ---- shapes.json
        StringBuilder shapesJson = new StringBuilder(1 << 20);
        shapesJson.append("{\"v\":").append(FORMAT_VERSION)
                .append(",\"degreeScale\":").append((long) DEGREE_SCALE)
                .append(",\"distanceScale\":").append((long) DISTANCE_SCALE)
                .append(",\"toleranceMetres\":").append(SHAPE_TOLERANCE_METRES)
                .append(",\"shapes\":{");
        int pointsBefore = 0;
        int pointsAfter = 0;
        boolean firstShape = true;
        for (String shapeId : usedShapes) {
            RouteShape original = snapshot.shape(shapeId).orElseThrow();
            RouteShape thin = ShapeSimplifier.simplify(original, SHAPE_TOLERANCE_METRES);
            pointsBefore += original.pointCount();
            pointsAfter += thin.pointCount();

            if (!firstShape) {
                shapesJson.append(',');
            }
            firstShape = false;
            string(shapesJson, shapeId).append(":{\"lat\":");
            deltas(shapesJson, thin.latitudes(), DEGREE_SCALE);
            shapesJson.append(",\"lon\":");
            deltas(shapesJson, thin.longitudes(), DEGREE_SCALE);
            shapesJson.append(",\"d\":");
            deltas(shapesJson, thin.cumulativeMetres(), DISTANCE_SCALE);
            shapesJson.append('}');
        }
        shapesJson.append("}}");

        // ---- timetable.json
        ServiceCalendar calendar = snapshot.calendar();
        StringBuilder json = new StringBuilder(1 << 20);
        json.append("{\"v\":").append(FORMAT_VERSION);
        json.append(",\"generatedAt\":");
        string(json, generatedAt.toString());
        json.append(",\"feedLastModified\":");
        string(json, snapshot.feedLastModified().toString());
        validity(calendar).ifPresent(range -> {
            json.append(",\"validFrom\":");
            string(json, range[0].format(BASIC_DATE));
            json.append(",\"validTo\":");
            string(json, range[1].format(BASIC_DATE));
        });

        json.append(",\"routes\":[");
        for (int i = 0; i < routes.size(); i++) {
            GtfsRoute route = routes.get(i);
            if (i > 0) {
                json.append(',');
            }
            // "i" is the static route_id. The live feed has used both it and the short name as
            // its route_id at different times, so the site is given both to match against.
            json.append("{\"i\":");
            string(json, route.routeId());
            json.append(",\"s\":");
            string(json, route.shortName());
            json.append(",\"l\":");
            string(json, route.longName() == null ? "" : route.longName());
            json.append(",\"c\":");
            string(json, route.colorHex() == null ? "" : route.colorHex());
            json.append('}');
        }
        json.append(']');

        json.append(",\"patterns\":[");
        boolean firstPattern = true;
        for (Pattern pattern : patternIndex.keySet()) {
            if (!firstPattern) {
                json.append(',');
            }
            firstPattern = false;
            json.append('[').append(pattern.routeIndex()).append(',')
                    .append(pattern.directionId()).append(',');
            string(json, pattern.shapeId()).append(',');
            string(json, pattern.serviceId()).append(',');
            string(json, pattern.headsign()).append(']');
        }
        json.append(']');

        json.append(",\"trips\":{\"numericIds\":").append(numericIds).append(",\"id\":[");
        long previousId = 0;
        for (int i = 0; i < trips.size(); i++) {
            if (i > 0) {
                json.append(',');
            }
            if (numericIds) {
                long id = Long.parseLong(trips.get(i).tripId());
                json.append(id - previousId);
                previousId = id;
            } else {
                string(json, trips.get(i).tripId());
            }
        }
        json.append("],\"p\":");
        ints(json, tripPattern);

        // -1 marks a trip the timetable could not time; it still resolves a live bus to a route.
        int[] starts = new int[trips.size()];
        int[] ends = new int[trips.size()];
        for (int i = 0; i < trips.size(); i++) {
            ScheduledTrip timed = scheduled.get(trips.get(i).tripId());
            starts[i] = timed == null ? -1 : timed.startSecondsOfDay();
            ends[i] = timed == null ? -1 : timed.endSecondsOfDay();
        }
        json.append(",\"s\":");
        ints(json, starts);
        json.append(",\"e\":");
        ints(json, ends);
        json.append('}');

        // Per path: thousandths of the running time elapsed at each equal step of distance.
        json.append(",\"timing\":{\"steps\":").append(TimingCurves.STEPS)
                .append(",\"scale\":").append(TIMING_SCALE).append(",\"curves\":{");
        boolean firstCurve = true;
        for (String shapeId : usedShapes) {
            double[] curve = timing.get(shapeId);
            if (curve == null) {
                continue;
            }
            if (!firstCurve) {
                json.append(',');
            }
            firstCurve = false;
            string(json, shapeId).append(":[");
            for (int i = 0; i < curve.length; i++) {
                if (i > 0) {
                    json.append(',');
                }
                json.append(Math.round(curve[i] * TIMING_SCALE));
            }
            json.append(']');
        }
        json.append("}}");

        json.append(",\"calendar\":{\"permissive\":").append(calendar.isPermissive());
        json.append(",\"weekly\":[");
        boolean firstService = true;
        for (ServiceCalendar.WeeklyService service : new TreeMap<>(calendar.weekly()).values()) {
            if (!firstService) {
                json.append(',');
            }
            firstService = false;
            json.append('[');
            string(json, service.serviceId()).append(',').append(dayMask(service.days())).append(',');
            string(json, service.startDate().format(BASIC_DATE)).append(',');
            string(json, service.endDate().format(BASIC_DATE)).append(']');
        }
        json.append("],\"added\":");
        exceptions(json, calendar.added());
        json.append(",\"removed\":");
        exceptions(json, calendar.removed());
        json.append("}}");

        Path shapesFile = outDir.resolve("shapes.json");
        Path timetableFile = outDir.resolve("timetable.json");
        Files.writeString(shapesFile, shapesJson, StandardCharsets.UTF_8);
        Files.writeString(timetableFile, json, StandardCharsets.UTF_8);

        return new Result(routes.size(), trips.size(), patternIndex.size(), usedShapes.size(),
                pointsBefore, pointsAfter, Files.size(shapesFile), Files.size(timetableFile));
    }

    /** The earliest start and latest end across the weekly services, if there are any. */
    private static Optional<LocalDate[]> validity(ServiceCalendar calendar) {
        LocalDate from = null;
        LocalDate to = null;
        for (ServiceCalendar.WeeklyService service : calendar.weekly().values()) {
            if (from == null || service.startDate().isBefore(from)) {
                from = service.startDate();
            }
            if (to == null || service.endDate().isAfter(to)) {
                to = service.endDate();
            }
        }
        return from == null ? Optional.empty() : Optional.of(new LocalDate[] {from, to});
    }

    /** Monday is bit 0 and Sunday is bit 6, matching {@link DayOfWeek#getValue()} minus one. */
    private static int dayMask(Collection<DayOfWeek> days) {
        int mask = 0;
        for (DayOfWeek day : days) {
            mask |= 1 << (day.getValue() - 1);
        }
        return mask;
    }

    private static void exceptions(StringBuilder out,
            Map<LocalDate, ? extends Collection<String>> byDate) {
        out.append('{');
        boolean first = true;
        for (Map.Entry<LocalDate, ? extends Collection<String>> entry
                : new TreeMap<>(byDate).entrySet()) {
            if (!first) {
                out.append(',');
            }
            first = false;
            string(out, entry.getKey().format(BASIC_DATE)).append(":[");
            boolean firstId = true;
            for (String serviceId : new TreeSet<>(entry.getValue())) {
                if (!firstId) {
                    out.append(',');
                }
                firstId = false;
                string(out, serviceId);
            }
            out.append(']');
        }
        out.append('}');
    }

    /** Rounds to integers at {@code scale}, then writes the first value and successive differences. */
    private static void deltas(StringBuilder out, double[] values, double scale) {
        out.append('[');
        long previous = 0;
        for (int i = 0; i < values.length; i++) {
            if (i > 0) {
                out.append(',');
            }
            long rounded = Math.round(values[i] * scale);
            out.append(rounded - previous);
            previous = rounded;
        }
        out.append(']');
    }

    private static void ints(StringBuilder out, int[] values) {
        out.append('[');
        for (int i = 0; i < values.length; i++) {
            if (i > 0) {
                out.append(',');
            }
            out.append(values[i]);
        }
        out.append(']');
    }

    /** Digits only, no leading zero, and short enough to be an exact JavaScript number. */
    private static boolean isPlainNumber(String value) {
        if (value == null || value.isEmpty() || value.length() > 15) {
            return false;
        }
        if (value.length() > 1 && value.charAt(0) == '0') {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < '0' || c > '9') {
                return false;
            }
        }
        return true;
    }

    private static int leadingNumber(String shortName) {
        int end = 0;
        while (end < shortName.length() && end < 9 && Character.isDigit(shortName.charAt(end))) {
            end++;
        }
        return end == 0 ? Integer.MAX_VALUE : Integer.parseInt(shortName.substring(0, end));
    }

    /** A JSON string literal. Route names are agency text, so everything is escaped. */
    static StringBuilder string(StringBuilder out, String value) {
        out.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> {
                    if (c < 0x20) {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                }
            }
        }
        return out.append('"');
    }
}
