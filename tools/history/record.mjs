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
 *
 * A copy is two minutes, so "bunched 90 times" reads as "bunched for about three hours". Shares
 * are always of MEASURED copies: a route that could not be judged was not "fine".
 *
 * Alongside, for the whole network: how many trips the timetable had under way, and how many of
 * those had a bus reporting. That second number is the one a "long gap" has to be read against,
 * because a bus missing from the feed and a bus missing from the road look the same.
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
export const COUNTS = ['seen', 'measured', 'together', 'bunched', 'even', 'spread', 'longGap'];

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
        skipped: { repeats: 0, stale: 0, unreadable: 0 },
        network: zeros(NETWORK),
        periods: {},            // period -> the same fields as network
        groups: {}              // "121:0" -> counts, see COUNTS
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

        // How many buses should be out, and how many of those are in the feed.
        const underWay = this.timetable.tripsUnderWay(clock);
        const seenNow = zeros(NETWORK);
        seenNow.copies = 1;
        seenNow.scheduled = underWay.count;
        for (const bus of feed.vehicles) {
            if (bus.timestampMs < headerMs - FRESH_MS) continue;
            seenNow.reporting++;
            if (!this.timetable.resolve(bus.tripId)) continue;
            seenNow.onTrip++;
            if (underWay.includes(bus.tripId)) seenNow.matched++;
        }

        for (const route of snapshot.routes) {
            const group = day.groups[route.headwayGroup] || (day.groups[route.headwayGroup] = {
                route: route.routeShortName, direction: route.directionId, headsign: route.headsign || '',
                ...zeros(COUNTS), periods: {}
            });
            if (route.headsign) group.headsign = route.headsign;
            const inPeriod = group.periods[period] || (group.periods[period] = COUNTS.map(() => 0));

            const field = route.vehicleCount >= 2 ? FIELD_OF[route.status] : undefined;
            const bump = name => { group[name]++; inPeriod[COUNTS.indexOf(name)]++; };
            bump('seen');
            seenNow.directions++;
            if (field) {
                bump('measured');
                bump(field);
                seenNow.measured++;
                if (field === 'even') seenNow.even++;
                else seenNow.problems++;
            }
        }

        const inPeriod = day.periods[period] || (day.periods[period] = zeros(NETWORK));
        for (const name of NETWORK) {
            day.network[name] += seenNow[name];
            inPeriod[name] += seenNow[name];
        }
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
