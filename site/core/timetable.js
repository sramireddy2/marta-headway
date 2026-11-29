/*
 * The scheduled feed, as the browser sees it.
 *
 * Reads the two files SiteDataExporter writes and answers the same two questions the Java
 * GtfsSnapshot answers on the server:
 *
 *   resolve(tripId)       which route, which way, along which path?
 *   scheduledFor(group)   how often is this route MEANT to run right now?
 *
 * The second is a port of dev.headway.gtfs.ScheduleIndex.scheduledFor, with one deliberate
 * difference described on the method.
 */

const SUPPORTED_VERSION = 1;

/** Trips starting within this much of the query time count towards the local headway. */
const WINDOW_SECONDS = 45 * 60;

const DAY_SECONDS = 86400;

/** Undoes the exporter's "first value, then differences" encoding. */
function undelta(values, scale) {
    const out = new Float64Array(values.length);
    let running = 0;
    for (let i = 0; i < values.length; i++) {
        running += values[i];
        out[i] = running / scale;
    }
    return out;
}

/**
 * @param {object} json parsed shapes.json
 * @returns {Map<string, object>} shapeId -> { id, lat, lon, dist, length }
 */
export function decodeShapes(json) {
    if (json.v !== SUPPORTED_VERSION) {
        throw new Error('shapes.json is format ' + json.v + ', this page reads ' + SUPPORTED_VERSION);
    }
    const shapes = new Map();
    for (const [id, raw] of Object.entries(json.shapes)) {
        const dist = undelta(raw.d, json.distanceScale);
        shapes.set(id, {
            id,
            lat: undelta(raw.lat, json.degreeScale),
            lon: undelta(raw.lon, json.degreeScale),
            dist,
            length: dist[dist.length - 1]
        });
    }
    return shapes;
}

export class Timetable {
    /**
     * @param {object} json parsed timetable.json
     * @param {Map<string, object>} shapes from decodeShapes
     */
    constructor(json, shapes) {
        if (json.v !== SUPPORTED_VERSION) {
            throw new Error('timetable.json is format ' + json.v + ', this page reads ' + SUPPORTED_VERSION);
        }
        this.generatedAt = json.generatedAt;
        this.feedLastModified = json.feedLastModified;
        this.validFrom = json.validFrom || null;
        this.validTo = json.validTo || null;
        this.shapes = shapes;

        this.routes = json.routes.map(r => ({ staticId: r.i, shortName: r.s, longName: r.l, color: r.c }));
        this.routeByAnyId = new Map();
        for (const route of this.routes) {
            // MARTA's live feed has used the short name ("15") as its route_id at one time and
            // the static route_id ("29168") at another, so both are indexed. Short names are
            // entered first and win a collision; the static ids are five digits and never do.
            this.routeByAnyId.set(route.shortName, route);
        }
        for (const route of this.routes) {
            if (!this.routeByAnyId.has(route.staticId)) this.routeByAnyId.set(route.staticId, route);
        }

        this.patterns = json.patterns.map(([routeIndex, directionId, shapeId, serviceId, headsign]) => {
            const route = this.routes[routeIndex];
            return {
                route,
                directionId,
                shape: shapes.get(shapeId) || null,
                serviceId,
                headsign,
                group: route.shortName + ':' + directionId
            };
        });

        // trip id -> index into the parallel arrays below
        const trips = json.trips;
        this.tripIndex = new Map();
        let running = 0;
        for (let i = 0; i < trips.id.length; i++) {
            if (trips.numericIds) {
                running += trips.id[i];
                this.tripIndex.set(String(running), i);
            } else {
                this.tripIndex.set(trips.id[i], i);
            }
        }
        this.tripPattern = trips.p;

        // group -> scheduled trips sorted by departure, exactly as ScheduleIndex holds them
        this.byGroup = new Map();
        for (let i = 0; i < trips.p.length; i++) {
            if (trips.s[i] < 0) continue;       // the timetable could not time this trip
            const pattern = this.patterns[trips.p[i]];
            if (!pattern.shape) continue;
            let list = this.byGroup.get(pattern.group);
            if (!list) this.byGroup.set(pattern.group, list = []);
            const duration = Math.max(1, trips.e[i] - trips.s[i]);
            list.push({
                serviceId: pattern.serviceId,
                shapeId: pattern.shape.id,
                start: trips.s[i],
                shapeLength: pattern.shape.length,
                speed: pattern.shape.length / duration
            });
        }
        for (const list of this.byGroup.values()) list.sort((a, b) => a.start - b.start);

        const calendar = json.calendar;
        this.permissive = calendar.permissive;
        this.weekly = calendar.weekly.map(([serviceId, dayMask, start, end]) => ({ serviceId, dayMask, start, end }));
        this.added = calendar.added;
        this.removed = calendar.removed;
        this.activeCache = new Map();
    }

    /** Everything the timetable knows about one live trip, or null if it has never heard of it. */
    resolve(tripId) {
        if (tripId == null) return null;
        const index = this.tripIndex.get(String(tripId));
        if (index === undefined) return null;
        const pattern = this.patterns[this.tripPattern[index]];
        return pattern.shape ? pattern : null;
    }

    /** A route by whatever the live feed calls it: static route_id or short name. */
    routeFor(realtimeRouteId) {
        return this.routeByAnyId.get(String(realtimeRouteId)) || null;
    }

    /** The services operating on a date ("YYYYMMDD"): weekly pattern first, then exceptions. */
    activeOn(dateKey) {
        let active = this.activeCache.get(dateKey);
        if (active) return active;

        active = new Set();
        const bit = 1 << mondayBasedDay(dateKey);
        for (const service of this.weekly) {
            // "YYYYMMDD" strings order the same way the dates do, so no parsing is needed.
            if (dateKey >= service.start && dateKey <= service.end && (service.dayMask & bit)) {
                active.add(service.serviceId);
            }
        }
        for (const id of this.added[dateKey] || []) active.add(id);
        for (const id of this.removed[dateKey] || []) active.delete(id);

        if (this.activeCache.size > 8) this.activeCache.clear();
        this.activeCache.set(dateKey, active);
        return active;
    }

    /** Whether the date falls inside the period this timetable was published for. */
    covers(dateKey) {
        if (!this.weekly.length) return true;
        return this.weekly.some(s => dateKey >= s.start && dateKey <= s.end);
    }

    /**
     * What the timetable says for one route and direction at one moment.
     *
     * The same calculation as ScheduleIndex.scheduledFor: take the trips whose service runs today
     * and which depart within 45 minutes of now, and use the median gap between them and the
     * median speed their running times imply.
     *
     * The one difference: this also looks at YESTERDAY's services, shifted by a day. GTFS writes a
     * 12:40 AM bus that belongs to Saturday's service as 24:40:00 on Saturday. Asking only for
     * Sunday's trips near 00:40 finds nothing, and every late-night route would read "cannot
     * say" precisely when a missed bus costs a rider the most.
     *
     * KNOWN LIMIT, reported rather than hidden. Departure times are taken at each trip's first
     * stop. When a direction is served by more than one path - branches, or short-turns starting
     * part-way along - those first stops are different places, and the gaps between their
     * departure times are not gaps anyone experiences. Real MARTA data, route 89 inbound: two
     * branches each every 30 minutes leave their own terminals at 07:30 and 07:34, 08:00 and
     * 08:02. Read naively that is "a bus every 4 minutes", and correctly spaced buses would then be
     * reported as a severe gap. So when the nearby trips use more than one path the result is
     * flagged mixedPaths, and callers must not judge the route against it.
     *
     * @param {string} group routeShortName:directionId
     * @param {{dateKey: string, previousDateKey: string, secondsOfDay: number}} clock agency-local
     * @returns {{headwaySeconds, averageSpeedMps, tripsConsidered, expectedSpacingMetres, mixedPaths}|null}
     */
    scheduledFor(group, clock) {
        const trips = this.byGroup.get(group);
        if (!trips || !trips.length) return null;

        const today = this.activeOn(clock.dateKey);
        const yesterday = this.activeOn(clock.previousDateKey);
        const filter = !this.permissive;

        // Offsets from "now" in seconds, so trips from the two service days share one timeline.
        const nearby = [];
        for (const trip of trips) {
            if (!filter || today.has(trip.serviceId)) {
                const offset = trip.start - clock.secondsOfDay;
                if (Math.abs(offset) <= WINDOW_SECONDS) nearby.push({ offset, trip });
            }
            if (filter && yesterday.has(trip.serviceId)) {
                const offset = trip.start - DAY_SECONDS - clock.secondsOfDay;
                if (Math.abs(offset) <= WINDOW_SECONDS) nearby.push({ offset, trip });
            }
        }
        if (nearby.length < 2) return null;     // two departures are needed to observe one gap
        nearby.sort((a, b) => a.offset - b.offset);

        // Median, not mean: one mid-morning break between peaks would otherwise drag the
        // "typical" headway well above what riders actually experience.
        const gaps = [];
        for (let i = 1; i < nearby.length; i++) {
            const gap = nearby[i].offset - nearby[i - 1].offset;
            if (gap > 0) gaps.push(gap);
        }
        if (!gaps.length) return null;
        gaps.sort((a, b) => a - b);
        const headwaySeconds = gaps[Math.floor(gaps.length / 2)];

        const speeds = [];
        for (const { trip } of nearby) {
            if (trip.shapeLength > 0) speeds.push(trip.speed);
        }
        if (!speeds.length) return null;
        speeds.sort((a, b) => a - b);
        const averageSpeedMps = speeds[Math.floor(speeds.length / 2)];

        const paths = new Set();
        for (const { trip } of nearby) paths.add(trip.shapeId);

        return {
            headwaySeconds,
            averageSpeedMps,
            tripsConsidered: nearby.length,
            expectedSpacingMetres: headwaySeconds * averageSpeedMps,
            mixedPaths: paths.size > 1
        };
    }
}

/** 0 for Monday through 6 for Sunday, from a "YYYYMMDD" key. */
function mondayBasedDay(dateKey) {
    const utc = Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(4, 6) - 1, +dateKey.slice(6, 8));
    return (new Date(utc).getUTCDay() + 6) % 7;
}

const AGENCY_ZONE = 'America/New_York';

const clockFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: AGENCY_ZONE,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
});

/**
 * The date and time of day in Atlanta for an instant.
 *
 * GTFS schedule times are agency-local. Looking up an 18:30 Atlanta schedule with the reader's
 * own clock - or with UTC - would compare a rush-hour service against a late-evening one and
 * report bunching on a route running exactly as planned. Someone checking their bus from another
 * time zone must get the same answer as someone standing at the stop.
 */
export function agencyClock(epochMs) {
    const parts = {};
    for (const part of clockFormat.formatToParts(new Date(epochMs))) parts[part.type] = part.value;
    const dateKey = parts.year + parts.month + parts.day;

    // Yesterday's calendar date, by stepping the civil date back in UTC where days are 24 hours.
    const previous = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day) - DAY_SECONDS * 1000);
    const previousDateKey = String(previous.getUTCFullYear())
        + String(previous.getUTCMonth() + 1).padStart(2, '0')
        + String(previous.getUTCDate()).padStart(2, '0');

    return {
        dateKey,
        previousDateKey,
        secondsOfDay: +parts.hour * 3600 + +parts.minute * 60 + +parts.second
    };
}
