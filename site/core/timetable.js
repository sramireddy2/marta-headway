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

import { project } from './geometry.js';

/** Trips starting within this much of the query time count towards the local headway. */
const WINDOW_SECONDS = 45 * 60;

/** A path serves a place if it passes this close to it. The same figure as shared.js uses. */
const SERVES_METRES = 40;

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

        // Per path: the fraction of the running time elapsed at equal steps of distance. Older
        // data files do not have it, and a path without a curve is taken at constant speed.
        this.curves = new Map();
        if (json.timing && json.timing.curves) {
            for (const [shapeId, raw] of Object.entries(json.timing.curves)) {
                this.curves.set(shapeId, Float64Array.from(raw, value => value / json.timing.scale));
            }
        }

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
        this.tripStart = trips.s;       // seconds after midnight of the service day; -1 if untimed
        this.tripEnd = trips.e;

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
                shape: pattern.shape,
                start: trips.s[i],
                duration,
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

    /**
     * Which scheduled trips are between their first and last stop at this moment.
     *
     * This is the timetable's answer to "how many buses should be out right now", which is what
     * the number of buses actually reporting has to be read against. Like scheduledFor, it counts
     * yesterday's services too, for the trips that run past midnight.
     *
     * @param {{dateKey: string, previousDateKey: string, secondsOfDay: number}} clock agency-local
     * @returns {{count: number, includes: (tripId: string) => boolean,
     *            byGroup: Map<string, {count: number, pattern: object}>}} byGroup says how many of
     *          them belong to each route-and-direction, with one of that direction's patterns
     *          for its name
     */
    tripsUnderWay(clock) {
        const today = this.activeOn(clock.dateKey);
        const yesterday = this.activeOn(clock.previousDateKey);
        const now = clock.secondsOfDay;
        const late = now + DAY_SECONDS;
        const flags = new Uint8Array(this.tripPattern.length);
        const byGroup = new Map();
        let count = 0;
        for (let i = 0; i < flags.length; i++) {
            const start = this.tripStart[i];
            if (start < 0) continue;
            const end = this.tripEnd[i];
            const pattern = this.patterns[this.tripPattern[i]];
            const serviceId = pattern.serviceId;
            const runsToday = this.permissive || today.has(serviceId);
            if ((runsToday && start <= now && now <= end)
                || (!this.permissive && yesterday.has(serviceId) && start <= late && late <= end)) {
                flags[i] = 1;
                count++;
                const group = byGroup.get(pattern.group);
                if (group) group.count++;
                else byGroup.set(pattern.group, { count: 1, pattern });
            }
        }
        const index = this.tripIndex;
        return {
            count,
            byGroup,
            includes(tripId) {
                const i = tripId == null ? undefined : index.get(String(tripId));
                return i !== undefined && flags[i] === 1;
            }
        };
    }

    /**
     * Where "now" stands against one trip's scheduled times.
     *
     * MARTA's feed goes on listing a bus under a trip long after that trip is over - parked at
     * the end of the line, or driving back - so the engine needs to ask whether the trip a bus
     * names is one the timetable has running. Times past midnight belong to the day before
     * (see scheduledFor), so the trip is read on whichever of the two days puts now nearer to it.
     *
     * @param {{secondsOfDay: number}} clock agency-local
     * @returns {{beforeStart: number, afterEnd: number, fraction: number}|null} seconds until its
     *          first stop, or since its last; both 0 while it is scheduled to be running.
     *          fraction is how much of its running time has gone, from 0 to 1. Null for a trip
     *          the timetable does not know or could not time.
     */
    tripTiming(tripId, clock) {
        const index = tripId == null ? undefined : this.tripIndex.get(String(tripId));
        if (index === undefined) return null;
        const start = this.tripStart[index];
        const end = this.tripEnd[index];
        if (start < 0 || end < start) return null;

        const outside = now => now < start ? start - now : now > end ? now - end : 0;
        const today = clock.secondsOfDay;
        const now = outside(today + DAY_SECONDS) < outside(today) ? today + DAY_SECONDS : today;
        return {
            beforeStart: Math.max(0, start - now),
            afterEnd: Math.max(0, now - end),
            fraction: end > start ? Math.max(0, Math.min(1, (now - start) / (end - start))) : 0
        };
    }

    /** Every trip id, in the order of tripStart, tripEnd and tripPattern. */
    tripIds() {
        if (!this.idList) {
            this.idList = new Array(this.tripPattern.length);
            for (const [id, index] of this.tripIndex) this.idList[index] = id;
        }
        return this.idList;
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
     * Whether the date is later than everything this timetable was published for: the timetable
     * has run out, and the one that follows it may cover the date. False for a date before it
     * began or in a hole in the middle, which no later timetable is going to reach back for.
     */
    endsBefore(dateKey) {
        return this.weekly.length > 0 && this.weekly.every(s => dateKey > s.end);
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
     * ONLY FOR DIRECTIONS WITH ONE PATH. Departure times are taken at each trip's first
     * stop. When a direction is served by more than one path - branches, or short-turns starting
     * part-way along - those first stops are different places, and the gaps between their
     * departure times are not gaps anyone experiences. Real MARTA data, route 89 inbound: two
     * branches each every 30 minutes leave their own terminals at 07:30 and 07:34, 08:00 and
     * 08:02. Read naively that is "a bus every 4 minutes", and correctly spaced buses would then be
     * reported as a severe gap. So when the nearby trips use more than one path the result is
     * flagged mixedPaths, and callers must ask scheduledAt about a particular place instead.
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
        return summarise(nearby);
    }

    /**
     * What the timetable says for one route and direction at one moment AT ONE PLACE.
     *
     * This is the question that has an answer when a direction has several paths. "How often is
     * route 89 meant to run?" has none: every 30 minutes on each branch, more often on the trunk
     * they share. "How often is a bus meant to pass this corner?" always has one.
     *
     * So: take every trip whose path passes the place, work out when it is scheduled to get
     * there, and look at the gaps between those times. Short-turns that start beyond the place
     * and branches that never reach it drop out by themselves.
     *
     * When a trip reaches the place comes from its start and end times and its path's timing
     * curve (see TimingCurves in the exporter) - not from the stop times themselves, which are
     * far too large to send to a browser. Against MARTA's stop times that is within 20 seconds at
     * the median and 77 seconds at the 90th percentile.
     *
     * One more difference from scheduledFor. Two paths timed separately rarely mesh evenly where
     * they meet: on a Sunday afternoon MARTA's route 2 has its two paths passing one stop
     * alternately 6 and 15 minutes apart. The middle gap of that list is 6, and against "every 6
     * minutes" the scheduled 15-minute wait would be reported as a severe gap. So here each gap
     * is first averaged with its neighbour - 10.5, 10.5, 10.5 - which is also what anyone would
     * call that service: a bus about every 10 minutes.
     *
     * @param {string} group routeShortName:directionId
     * @param {{dateKey: string, previousDateKey: string, secondsOfDay: number}} clock agency-local
     * @param {number} latitude a point on the road, not a raw GPS fix
     * @param {number} longitude
     * @param {(shape: object) => (number|null)} [locate] how far along a given path the place
     *        is, or null if that path does not pass it. Without one, the nearest point of each
     *        path is used - which is the wrong answer on a path that passes the place twice,
     *        so a caller that knows better (the engine does) should say.
     * @returns {object|null} the same fields as scheduledFor
     */
    scheduledAt(group, clock, latitude, longitude, locate = null) {
        const trips = this.byGroup.get(group);
        if (!trips || !trips.length) return null;

        const today = this.activeOn(clock.dateKey);
        const yesterday = this.activeOn(clock.previousDateKey);
        const filter = !this.permissive;

        // Per path: the share of a trip's running time used up on reaching this place, or null
        // when the path does not come here.
        const reach = new Map();
        const nearby = [];
        for (const trip of trips) {
            const runsToday = !filter || today.has(trip.serviceId);
            const ranYesterday = filter && yesterday.has(trip.serviceId);
            if (!runsToday && !ranYesterday) continue;

            let share = reach.get(trip.shapeId);
            if (share === undefined) {
                let distance = null;
                if (locate) {
                    distance = locate(trip.shape);
                } else {
                    const p = project(trip.shape, latitude, longitude);
                    if (p.crossTrackMetres <= SERVES_METRES) distance = p.distanceAlongRouteMetres;
                }
                share = distance === null ? null : this.timeShareAt(trip.shape, distance);
                reach.set(trip.shapeId, share);
            }
            if (share === null) continue;

            const passes = trip.start + share * trip.duration;
            if (runsToday) {
                const offset = passes - clock.secondsOfDay;
                if (Math.abs(offset) <= WINDOW_SECONDS) nearby.push({ offset, trip });
            }
            if (ranYesterday) {
                const offset = passes - DAY_SECONDS - clock.secondsOfDay;
                if (Math.abs(offset) <= WINDOW_SECONDS) nearby.push({ offset, trip });
            }
        }
        return summarise(nearby, true);
    }

    /** The fraction of a trip's running time that has passed when it is this far along its path. */
    timeShareAt(shape, distanceMetres) {
        const fraction = shape.length > 0 ? Math.max(0, Math.min(1, distanceMetres / shape.length)) : 0;
        const curve = this.curves.get(shape.id);
        if (!curve) return fraction;        // constant speed

        const position = fraction * (curve.length - 1);
        const index = Math.min(curve.length - 2, Math.floor(position));
        return curve[index] + (position - index) * (curve[index + 1] - curve[index]);
    }
}

/**
 * Turns the trips passing near "now" into a typical gap and a typical speed.
 *
 * @param {Array<{offset: number, trip: object}>} nearby
 * @param {boolean} [evenOut] average each gap with the one after it before taking the middle
 *        value, so a timetable that alternates short and long gaps reads as its real frequency
 */
function summarise(nearby, evenOut = false) {
    if (nearby.length < 2) return null;     // two departures are needed to observe one gap
    nearby.sort((a, b) => a.offset - b.offset);

    // Median, not mean: one mid-morning break between peaks would otherwise drag the
    // "typical" headway well above what riders actually experience.
    let gaps = [];
    for (let i = 1; i < nearby.length; i++) {
        const gap = nearby[i].offset - nearby[i - 1].offset;
        if (gap > 0) gaps.push(gap);
    }
    if (!gaps.length) return null;
    if (evenOut && gaps.length > 1) {
        const paired = [];
        for (let i = 1; i < gaps.length; i++) paired.push((gaps[i - 1] + gaps[i]) / 2);
        gaps = paired;
    }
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
