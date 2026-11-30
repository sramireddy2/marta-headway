/*
 * Turns archived copies of the feed into the daily record.
 *
 * The live page can only say what is happening now. To say "route 15 was bunched for a fifth of
 * last week's evening peak" something has to have been watching all week, and nothing is: the
 * site has no server. So the relay keeps a raw copy of the feed every two minutes, and this
 * replays those copies through THE SAME engine the page runs - same snapping, same gaps, same
 * thresholds - and counts what it finds.
 *
 * What is counted, per day and per route-and-direction, is copies:
 *
 *   seen       copies in which that direction had at least one bus reporting
 *   measured   of those, copies in which it had a verdict (two buses out, and a timetable)
 *   together, bunched, even, spread, longGap   the verdict, one count each
 *   scheduled  trips the timetable had under way in that direction, summed over the copies
 *   matched    of those, the ones that had a bus reporting
 *
 * A copy is two minutes, so "bunched 90 times" reads as "bunched for about three hours". Shares
 * of the verdicts are always of MEASURED copies: a route that could not be judged was not "fine".
 * matched / scheduled is the share of the timetable that showed up in the feed - what New York's
 * MTA publishes as "service delivered" and Chicago's volunteers track as ghost buses - and it is
 * the number every "long gap" has to be read against, because a bus missing from the feed and a
 * bus missing from the road look the same.
 *
 * Three more things are kept per direction, for the analyses on the record page:
 *
 *   headway    the scheduled gap, in seconds, summed over the measured copies - so its average
 *              says whether this is a frequent route, where spacing matters most
 *   where      ten counts: which tenth of the route the closest pair was on, each time the
 *              verdict was "together" or "bunched" - where on the street the bunching happens
 *   wait       the sum of the gaps between consecutive buses, in seconds, and the sum of their
 *              squares. From these comes the average wait of a rider who turns up at random
 *              (sum of squares / twice the sum), the measure London and New York use. It is
 *              recorded but not yet shown: with part of the fleet not reporting, the gaps are
 *              too long by an unknown amount.
 *
 * No clock, no network, no files: copies in, plain objects out, so it runs under `node --test`.
 */
import { decodeVehiclePositions } from '../../site/core/protobuf.js';
import { agencyClock } from '../../site/core/timetable.js';
import { HeadwayEngine, FRESH_MS } from '../../site/core/engine.js';

/** How far apart the relay takes its copies. Written into every record, so it can change later. */
export const MINUTES_PER_COPY = 2;

/**
 * The engine tells a bus on its break from a bus on its way by how far it has moved lately.
 * With copies two minutes apart, "lately" has to span two of them.
 */
const REPLAY_TRACK_WINDOW_MS = 150_000;

/** A copy whose own timestamp is this far from when it was taken is MARTA's feed standing still. */
const MAX_FEED_LAG_MS = 10 * 60_000;

/** Parts of the day, by the hour they start, in Atlanta time. */
export const PERIODS = [
    ['night', 0], ['am', 6], ['midday', 9], ['pm', 15], ['evening', 19]
];

/** Order of the numbers in a group's per-period array, and of the fields beside it. */
export const COUNTS = ['seen', 'measured', 'together', 'bunched', 'even', 'spread', 'longGap', 'scheduled', 'matched'];

/** How many stretches a route is cut into for "where does the bunching happen". */
export const WHERE_BINS = 10;

const FIELD_OF = {
    SEVERE_BUNCHING: 'together', BUNCHING: 'bunched', ON_SCHEDULE: 'even',
    GAPPING: 'spread', SEVERE_GAPPING: 'longGap'
};

const NETWORK = ['copies', 'reporting', 'onTrip', 'scheduled', 'matched',
    'directions', 'measured', 'even', 'problems'];

export function periodOf(secondsOfDay) {
    const hour = Math.floor(secondsOfDay / 3600);
    let name = PERIODS[0][0];
    for (const [period, from] of PERIODS) if (hour >= from) name = period;
    return name;
}

/** "20261129" -> "2026-11-29" */
const dashed = key => key.slice(0, 4) + '-' + key.slice(4, 6) + '-' + key.slice(6, 8);

function zeros(names) {
    return Object.fromEntries(names.map(name => [name, 0]));
}

/** A day with nothing in it yet. */
export function emptyDay(date) {
    return {
        v: 1,
        date,
        minutesPerCopy: MINUTES_PER_COPY,
        hours: [],              // the UTC hours already folded in, so none is counted twice
        skipped: { repeats: 0, stale: 0, unreadable: 0, missed: 0 },
        network: zeros(NETWORK),
        periods: {},            // period -> the same fields as network
        groups: {}              // "121:0" -> counts, see COUNTS
    };
}

function emptyGroup(route, direction, headsign) {
    return {
        route, direction, headsign: headsign || '',
        ...zeros(COUNTS),
        headway: 0,
        wait: [0, 0],
        where: new Array(WHERE_BINS).fill(0),
        periods: {}
    };
}

export class Recorder {
    /**
     * @param {import('../../site/core/timetable.js').Timetable} timetable
     * @param {Map<string, object>} [days] days already on disk, by date, to be added to
     */
    constructor(timetable, days = new Map()) {
        this.timetable = timetable;
        this.engine = new HeadwayEngine(timetable, { trackWindowMs: REPLAY_TRACK_WINDOW_MS });
        this.days = days;
        this.touched = new Set();
        this.lastHeaderMs = 0;
    }

    day(date) {
        let day = this.days.get(date);
        if (!day) this.days.set(date, day = emptyDay(date));
        return day;
    }

    /**
     * Folds one hour of copies in.
     *
     * @param {string} hour "2026-11-29T15", UTC
     * @param {Array<{atSeconds: number, bytes: Uint8Array}>} copies oldest first
     * @returns {boolean} false if that hour was already in the record and nothing was done
     */
    addHour(hour, copies) {
        // Atlanta is a whole number of hours from UTC, so one UTC hour is always one local date.
        const date = dashed(agencyClock(Date.parse(hour + ':00:00Z')).dateKey);
        const day = this.day(date);
        if (day.hours.includes(hour)) return false;

        for (const copy of copies) this.addCopy(day, copy.atSeconds * 1000, copy.bytes);
        day.hours.push(hour);
        day.hours.sort();
        this.touched.add(date);
        return true;
    }

    addCopy(day, takenAtMs, bytes) {
        if (!bytes.length) {
            // The relay files an empty entry when MARTA did not answer three times running.
            day.skipped.missed = (day.skipped.missed || 0) + 1;
            return;
        }
        let feed;
        try {
            feed = decodeVehiclePositions(bytes);
        } catch {
            day.skipped.unreadable++;
            return;
        }
        const headerMs = feed.timestampMs;
        if (!(headerMs > 0) || Math.abs(headerMs - takenAtMs) > MAX_FEED_LAG_MS) {
            day.skipped.stale++;        // MARTA's feed had stopped updating; nothing new to learn
            return;
        }
        if (headerMs <= this.lastHeaderMs) {
            day.skipped.repeats++;      // the same reading as the copy before it
            return;
        }
        this.lastHeaderMs = headerMs;

        const snapshot = this.engine.ingest(feed);
        const clock = agencyClock(headerMs);
        const period = periodOf(agencyClock(takenAtMs).secondsOfDay);

        const groupFor = (key, route, direction, headsign) => {
            const group = day.groups[key] || (day.groups[key] = emptyGroup(route, direction, headsign));
            if (headsign && !group.headsign) group.headsign = headsign;
            return group;
        };
        const bump = (group, name, by = 1) => {
            group[name] += by;
            const inPeriod = group.periods[period] || (group.periods[period] = COUNTS.map(() => 0));
            inPeriod[COUNTS.indexOf(name)] += by;
        };

        // ---- how many buses should be out, and how many of those are in the feed
        const underWay = this.timetable.tripsUnderWay(clock);
        const seenNow = zeros(NETWORK);
        seenNow.copies = 1;
        seenNow.scheduled = underWay.count;
        for (const [key, { count, pattern }] of underWay.byGroup) {
            // A direction with trips scheduled and no bus reporting at all still gets a line:
            // that is exactly the direction a rider most needs the record to show.
            bump(groupFor(key, pattern.route.shortName, pattern.directionId, pattern.headsign), 'scheduled', count);
        }
        for (const bus of feed.vehicles) {
            if (bus.timestampMs < headerMs - FRESH_MS) continue;
            seenNow.reporting++;
            const pattern = this.timetable.resolve(bus.tripId);
            if (!pattern) continue;
            seenNow.onTrip++;
            if (!underWay.includes(bus.tripId)) continue;
            seenNow.matched++;
            bump(groupFor(pattern.group, pattern.route.shortName, pattern.directionId, pattern.headsign), 'matched');
        }

        // ---- the verdicts
        for (const route of snapshot.routes) {
            const group = groupFor(route.headwayGroup, route.routeShortName, route.directionId, route.headsign);
            if (route.headsign) group.headsign = route.headsign;

            const field = route.vehicleCount >= 2 ? FIELD_OF[route.status] : undefined;
            bump(group, 'seen');
            seenNow.directions++;
            if (!field) continue;

            bump(group, 'measured');
            bump(group, field);
            seenNow.measured++;
            if (field === 'even') seenNow.even++;
            else seenNow.problems++;

            // Whole seconds, so the record stays whole numbers that add up exactly.
            group.headway += Math.round(route.scheduledHeadwaySeconds);
            if (route.averageSpeedMps > 0) {
                for (const gap of route.gapsMetres) {
                    const seconds = Math.round(gap / route.averageSpeedMps);
                    group.wait[0] += seconds;
                    group.wait[1] += seconds * seconds;
                }
            }
            if (field === 'together' || field === 'bunched') {
                const fraction = this.whereAlong(snapshot, route);
                if (fraction !== null) group.where[Math.min(WHERE_BINS - 1, Math.floor(fraction * WHERE_BINS))]++;
            }
        }

        const inPeriod = day.periods[period] || (day.periods[period] = zeros(NETWORK));
        for (const name of NETWORK) {
            day.network[name] += seenNow[name];
            inPeriod[name] += seenNow[name];
        }
    }

    /**
     * How far along its own path the bus at the back of the closest pair is, from 0 at the first
     * stop to 1 at the last. Null if that bus cannot be placed.
     */
    whereAlong(snapshot, route) {
        const vehicleId = route.worstPairVehicles && route.worstPairVehicles[0];
        const state = vehicleId && this.engine.vehicles.get(vehicleId);
        if (!state || !state.pattern || !state.track.length) return null;
        const length = state.pattern.shape.length;
        if (!(length > 0)) return null;
        return Math.max(0, Math.min(1, state.track[state.track.length - 1].distanceMetres / length));
    }
}

/**
 * A day as text. One group per line, in route order, so a change to the record shows up in a
 * diff as the lines that changed and the file can be read without a tool.
 */
export function serialiseDay(day) {
    const groups = Object.keys(day.groups).sort((a, b) =>
        a.localeCompare(b, 'en', { numeric: true }));
    const head = { ...day };
    delete head.groups;
    const lines = groups.map(key => '    ' + JSON.stringify(key) + ': ' + JSON.stringify(day.groups[key]));
    return JSON.stringify(head, null, 2).replace(/\n}$/, ',\n  "groups": {\n' + lines.join(',\n') + '\n  }\n}\n');
}
