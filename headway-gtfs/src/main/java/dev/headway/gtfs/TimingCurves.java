package dev.headway.gtfs;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.TreeMap;
import java.util.zip.ZipFile;
import org.apache.commons.csv.CSVParser;
import org.apache.commons.csv.CSVRecord;

/**
 * For each path, how a bus's running time is spread along it.
 *
 * <h2>Why the site needs this</h2>
 *
 * Some directions are served by more than one path: a short-turn that starts half way, or two
 * branches that join a shared trunk. To say how often a bus is <em>meant</em> to pass a place on
 * the shared part, the site has to know when each scheduled trip gets there - not when it left its
 * own first stop, which for two branches are two different places.
 *
 * <p>The cheap answer is to assume a bus covers its trip at constant speed. Measured against
 * MARTA's own stop times on the affected routes, that guess is wrong by 69 seconds at the median
 * stop and by four and a half minutes at the 90th percentile: buses crawl through downtown and
 * run freely further out. That is too coarse to tell a 12-minute gap from a 16-minute one.
 *
 * <p>So this reads {@code stop_times.txt} once more and keeps, per path, one curve: the fraction
 * of the running time that has passed at each twentieth of the distance, averaged over every trip
 * on that path. With the curve the same error is 20 seconds at the median and 77 at the 90th
 * percentile, and the cost is 21 small numbers per path.
 *
 * <p>The streaming job does not need any of this, which is why it lives here and not in
 * {@link GtfsStaticLoader}: the loader stays a single pass that keeps two times per trip.
 */
final class TimingCurves {

    /** The curve has a value at each of {@code STEPS + 1} evenly spaced distances, ends included. */
    static final int STEPS = 20;

    private TimingCurves() {}

    /**
     * Reads the curves for every path used by the given trips.
     *
     * @param zipFile the GTFS archive
     * @param trips   the trips to learn from, by trip id; rows for any other trip are ignored
     * @return shape id to {@code STEPS + 1} fractions rising from 0 to 1
     */
    static Map<String, double[]> read(Path zipFile, Map<String, GtfsTrip> trips) throws IOException {
        Map<String, Stops> byTrip = new HashMap<>(trips.size() * 2);
        try (ZipFile zip = new ZipFile(zipFile.toFile())) {
            if (zip.getEntry("stop_times.txt") == null) {
                return Map.of();
            }
            try (CSVParser parser = GtfsStaticLoader.open(zip, "stop_times.txt")) {
                boolean hasDistance = parser.getHeaderMap().containsKey("shape_dist_traveled");
                if (!hasDistance) {
                    return Map.of(); // nothing to place a stop along the path with
                }
                for (CSVRecord row : parser) {
                    String tripId = row.get("trip_id");
                    if (!trips.containsKey(tripId)) {
                        continue;
                    }
                    int sequence = parseInt(row.get("stop_sequence"));
                    int departure = ScheduledTrip.parseGtfsTime(row.get("departure_time"));
                    int time = departure >= 0
                            ? departure
                            : ScheduledTrip.parseGtfsTime(row.get("arrival_time"));
                    if (sequence < 0 || time < 0) {
                        continue;
                    }
                    byTrip.computeIfAbsent(tripId, id -> new Stops())
                            .add(sequence, parseDistance(row.get("shape_dist_traveled")), time);
                }
            }
        }

        Averager averager = new Averager();
        for (Map.Entry<String, Stops> entry : byTrip.entrySet()) {
            double[] fractions = entry.getValue().fractions();
            if (fractions != null) {
                averager.add(trips.get(entry.getKey()).shapeId(), fractions);
            }
        }
        return averager.curves();
    }

    /** The stops of one trip, in whatever order the file listed them. */
    static final class Stops {
        private int count;
        private int[] sequence = new int[48];
        private double[] distance = new double[48];
        private int[] seconds = new int[48];

        /** @param distance along the path in the feed's own unit, or NaN when the row has none */
        void add(int stopSequence, double distance, int secondsOfDay) {
            if (count == sequence.length) {
                sequence = Arrays.copyOf(sequence, count * 2);
                this.distance = Arrays.copyOf(this.distance, count * 2);
                seconds = Arrays.copyOf(seconds, count * 2);
            }
            sequence[count] = stopSequence;
            this.distance[count] = distance;
            seconds[count] = secondsOfDay;
            count++;
        }

        /**
         * The fraction of this trip's running time elapsed at each step of distance.
         *
         * <p>Null when the trip cannot say: fewer than two usable stops, no running time, or
         * distances that go backwards, which means they are not distances along this path.
         */
        double[] fractions() {
            Integer[] order = new Integer[count];
            for (int i = 0; i < count; i++) {
                order[i] = i;
            }
            Arrays.sort(order, (a, b) -> Integer.compare(sequence[a], sequence[b]));

            double[] d = new double[count];
            int[] t = new int[count];
            int n = 0;
            for (int k = 0; k < count; k++) {
                int i = order[k];
                // MARTA leaves the distance of a trip's first stop blank. It is the start: zero.
                double value = Double.isNaN(distance[i]) ? (k == 0 ? 0.0 : Double.NaN) : distance[i];
                if (Double.isNaN(value)) {
                    continue;
                }
                if (n > 0 && (value < d[n - 1] || seconds[i] < t[n - 1])) {
                    return null;
                }
                d[n] = value;
                t[n] = seconds[i];
                n++;
            }
            if (n < 2 || d[n - 1] <= d[0] || t[n - 1] <= t[0]) {
                return null;
            }

            double span = d[n - 1] - d[0];
            double duration = t[n - 1] - t[0];
            double[] out = new double[STEPS + 1];
            int segment = 0;
            for (int step = 0; step <= STEPS; step++) {
                double target = d[0] + span * step / STEPS;
                while (segment < n - 2 && d[segment + 1] < target) {
                    segment++;
                }
                double width = d[segment + 1] - d[segment];
                double along = width <= 0 ? 0 : (target - d[segment]) / width;
                along = Math.max(0, Math.min(1, along));
                double at = t[segment] + along * (t[segment + 1] - t[segment]);
                out[step] = (at - t[0]) / duration;
            }
            out[0] = 0;
            out[STEPS] = 1;
            return out;
        }
    }

    /** Averages the per-trip fractions of every trip on a path into that path's one curve. */
    static final class Averager {
        private final Map<String, double[]> sums = new HashMap<>();
        private final Map<String, Integer> counts = new HashMap<>();

        void add(String shapeId, double[] fractions) {
            double[] sum = sums.computeIfAbsent(shapeId, id -> new double[STEPS + 1]);
            for (int i = 0; i <= STEPS; i++) {
                sum[i] += fractions[i];
            }
            counts.merge(shapeId, 1, Integer::sum);
        }

        /** Sorted by shape id, so the exported file is the same from one run to the next. */
        Map<String, double[]> curves() {
            Map<String, double[]> out = new TreeMap<>();
            for (Map.Entry<String, double[]> entry : sums.entrySet()) {
                int trips = counts.get(entry.getKey());
                double[] curve = new double[STEPS + 1];
                for (int i = 0; i <= STEPS; i++) {
                    curve[i] = entry.getValue()[i] / trips;
                    // An average of rising curves rises; this only guards against rounding.
                    if (i > 0 && curve[i] < curve[i - 1]) {
                        curve[i] = curve[i - 1];
                    }
                }
                curve[0] = 0;
                curve[STEPS] = 1;
                out.put(entry.getKey(), curve);
            }
            return out;
        }
    }

    private static int parseInt(String value) {
        try {
            return Integer.parseInt(value.trim());
        } catch (RuntimeException e) {
            return -1;
        }
    }

    private static double parseDistance(String value) {
        if (value == null || value.isBlank()) {
            return Double.NaN;
        }
        try {
            return Double.parseDouble(value.trim());
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
    }
}
