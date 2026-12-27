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
 *   matched    of those, the ones that had a bus reporting at that very moment
 *   tripsDue   scheduled trips whose whole run fell inside the hours recorded
 *   tripsSeen  of those, the ones a bus reported at any point (see settleTrips)
 *   checked    of the trips due, the ones MARTA's list of cancelled trips was being kept for
 *   checkedSeen    of those, the ones a bus reported
 *   cancelled      of those, the ones MARTA listed as cancelled and no bus reported
 *   cancelledSeen  of those, the ones listed as cancelled that a bus reported all the same
 *
 * A copy is two minutes, so "bunched 90 times" reads as "bunched for about three hours". Shares
 * of the verdicts are always of MEASURED copies: a route that could not be judged was not "fine".
 *
 * tripsSeen / tripsDue is the share of the timetable that showed up in the feed - what Chicago's
 * volunteers track as ghost buses - and it is the number every "long gap" has to be read against,
 * because a bus missing from the feed and a bus missing from the road look the same. It is counted
 * trip by trip and not moment by moment (matched / scheduled) because a bus running ten minutes
 * late is, for ten minutes, reporting a trip the timetable says is over while the trip it should
 * have begun has nobody on it: moment by moment that bus is missing twice, and in the first day
 * recorded that alone took nine points off the figure.
 *
 * A trip that was never seen may have been cancelled, and MARTA says which are, in another feed.
 * The relay has kept that list since late December 2026; `checked` is there because trips from
 * before it cannot be asked about. checked - checkedSeen - cancelled is what is left: trips MARTA
 * did not call off and no bus was seen on. A bus seen wins over the list, because a bus was there.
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
import { decodeVehiclePositions, decodeCancelledTrips } from '../../site/core/protobuf.js';
import { agencyClock } from '../../site/core/timetable.js';
import { HeadwayEngine, FRESH_MS } from '../../site/core/engine.js';

/** How far apart the relay takes its copies. Written into every record, so it can change later. */
export const MINUTES_PER_COPY = 2;

/**
 * The engine tells a bus on its break from a bus on its way by how far it has moved lately.
 * With copies two minutes apart, "lately" has to span two of them.
 */
const REPLAY_TRACK_WINDOW_MS = 150_000;

/** ...and the track kept has to span three, to see a bus that has stopped for good. */
const REPLAY_KEEP_MS = 300_000;

/** A copy whose own timestamp is this far from when it was taken is MARTA's feed standing still. */
const MAX_FEED_LAG_MS = 10 * 60_000;

/** Parts of the day, by the hour they start, in Atlanta time. */
export const PERIODS = [
    ['night', 0], ['am', 6], ['midday', 9], ['pm', 15], ['evening', 19]
];

/** Order of the numbers in a group's per-period array, and of the fields beside it. */
export const COUNTS = ['seen', 'measured', 'together', 'bunched', 'even', 'spread', 'longGap', 'scheduled', 'matched',
    'tripsDue', 'tripsSeen', 'checked', 'checkedSeen', 'cancelled', 'cancelledSeen'];

/**
 * Which way of counting made a day's file. It goes up whenever the same copies would give
 * different numbers, so that days counted the old way are never added to days counted the new
 * way: build.mjs counts them again while the relay still has their copies.
 *
 *   1  the first record
 *   2  buses parked, waiting at a terminal or heading back under a finished trip are no longer
 *      measured as if they were running; trips are counted as seen or not, one by one
 *   3  a day comes out the same whichever hours its runs happened to start at: each run is
 *      shown the whole hour before, and a tie between two headsigns no longer goes to whichever
 *      bus was met first. Under method 2 that moved about three bus-readings a day between
 *      "running" and "set aside" and the name of a few branching directions; no verdict changed
 */
export const METHOD = 3;

const HOUR_MS = 3_600_000;

/**
 * An hour counts as watched when at least this many of its thirty copies could be used. Below
 * that, a trip not seen in it may only mean nobody was looking.
 */
export const WATCHED_COPIES = 10;

/**
 * An hour's cancellations count as known when at least this many of its six lists could be used.
 * A trip stays on the list for hours before it was due to leave, so half of them is plenty.
 */
export const WATCHED_LISTS = 3;

/** How many stretches a route is cut into for "where does the bunching happen". */
export const WHERE_BINS = 10;

const FIELD_OF = {
    SEVERE_BUNCHING: 'together', BUNCHING: 'bunched', ON_SCHEDULE: 'even',
    GAPPING: 'spread', SEVERE_GAPPING: 'longGap'
};

const NETWORK = ['copies', 'reporting', 'onTrip', 'scheduled', 'matched',
    'directions', 'measured', 'even', 'problems', 'running', 'setAside', 'tripsDue', 'tripsSeen',
    'checked', 'checkedSeen', 'cancelled', 'cancelledSeen'];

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
        method: METHOD,
        date,
        minutesPerCopy: MINUTES_PER_COPY,
        hours: [],              // the UTC hours already folded in, so none is counted twice
        tripHours: [],          // the UTC hours whose scheduled trips have been counted
        skipped: { repeats: 0, stale: 0, unreadable: 0, missed: 0 },
        network: zeros(NETWORK),
        periods: {},            // period -> the same fields as network
        groups: {},             // "121:0" -> counts, see COUNTS
        seenTrips: {}           // UTC hour -> the trips buses reported in it, see packIds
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
        this.engine = new HeadwayEngine(timetable, { trackWindowMs: REPLAY_TRACK_WINDOW_MS, keepMs: REPLAY_KEEP_MS });
        this.days = days;
        this.touched = new Set();
        this.lastHeaderMs = 0;
    }

    day(date) {
        let day = this.days.get(date);
        if (!day) this.days.set(date, day = emptyDay(date));
        return day;
    }

    /** The day a UTC hour belongs to. Atlanta is a whole number of hours from UTC. */
    dayOf(hour) {
        return this.day(dashed(agencyClock(Date.parse(hour + ':00:00Z')).dateKey));
    }

    /** The same, but never starting a day that is not there: for looking, not for adding. */
    dayIfAny(hour) {
        return this.days.get(dashed(agencyClock(Date.parse(hour + ':00:00Z')).dateKey)) || null;
    }

    group(day, key, route, direction, headsign) {
        const group = day.groups[key] || (day.groups[key] = emptyGroup(route, direction, headsign));
        if (headsign && !group.headsign) group.headsign = headsign;
        return group;
    }

    bump(group, period, name, by = 1) {
        group[name] = (group[name] || 0) + by;
        const inPeriod = group.periods[period] || (group.periods[period] = COUNTS.map(() => 0));
        while (inPeriod.length < COUNTS.length) inPeriod.push(0);
        inPeriod[COUNTS.indexOf(name)] += by;
    }

    /**
     * Shows the engine some copies without counting them.
     *
     * Whether a bus is moving is judged against where it was in the copy before, and which pass
     * of a street it is on by where it has been. A run that starts cold has neither, so build.mjs
     * hands over the hour already recorded and the first copy that counts is judged like any
     * other. The copies shown are chosen exactly as the ones counted are: a copy that would not
     * have been counted is not shown either.
     */
    warmUp(copies) {
        for (const copy of copies) {
            const { feed } = this.read(copy.atSeconds * 1000, copy.bytes);
            if (feed) this.engine.ingest(feed);
        }
    }

    /**
     * Decides whether one copy can be used, and reads it if so.
     *
     * @returns {{feed?: object, skipped?: 'missed'|'unreadable'|'stale'|'repeats'}}
     */
    read(takenAtMs, bytes) {
        // The relay files an empty entry when MARTA did not answer three times running.
        if (!bytes.length) return { skipped: 'missed' };
        let feed;
        try {
            feed = decodeVehiclePositions(bytes);
        } catch {
            return { skipped: 'unreadable' };
        }
        // MARTA's feed had stopped updating, or the copy was filed under a time it was not taken
        // at. Either way what it says is not what was happening then.
        const headerMs = feed.timestampMs;
        if (!(headerMs > 0) || Math.abs(headerMs - takenAtMs) > MAX_FEED_LAG_MS) return { skipped: 'stale' };
        // The same reading as the copy before it.
        if (headerMs <= this.lastHeaderMs) return { skipped: 'repeats' };
        this.lastHeaderMs = headerMs;
        return { feed };
    }

    /**
     * Folds one hour of copies in.
     *
     * @param {string} hour "2026-11-29T15", UTC
     * @param {Array<{atSeconds: number, bytes: Uint8Array}>} copies oldest first
     * @param {Array<{atSeconds: number, bytes: Uint8Array}>} [lists] the lists of cancelled trips
     *        kept in that hour, if any were
     * @returns {boolean} false if that hour was already in the record and nothing was done
     */
    addHour(hour, copies, lists = []) {
        const day = this.dayOf(hour);
        // A day counted an older way is never added to: its numbers would stop meaning anything.
        if ((day.method || 1) !== METHOD || day.hours.includes(hour)) return false;

        const seen = new Set();
        const before = day.network.copies || 0;
        for (const copy of copies) this.addCopy(day, copy.atSeconds * 1000, copy.bytes, seen);
        day.hours.push(hour);
        day.hours.sort();
        // Only an hour that was properly watched gets a list of the trips seen in it, even an
        // empty one. An hour with a hole where the copies should be has none, and no trip that
        // ran through it is counted for or against the feed.
        if ((day.network.copies || 0) - before >= WATCHED_COPIES) {
            (day.seenTrips || (day.seenTrips = {}))[hour] = packIds(seen);
        }
        const cancelled = readLists(lists);
        if (cancelled) (day.cancelledTrips || (day.cancelledTrips = {}))[hour] = cancelled;
        this.touched.add(day.date);

        // The trips that were due to finish in the hour before can be counted now: a bus running
        // late on one of them has had this hour to show up in.
        this.settleTrips(hourBefore(hour));
        return true;
    }

    /**
     * Counts the scheduled trips that were due to finish in one hour, and how many of them a bus
     * ever reported.
     *
     * A trip is counted when the record watched its whole run - every hour from the one it was
     * due to start in to the one after it was due to finish - so a trip the record only caught
     * part of is not held against the feed. It is "seen" if any bus reported its trip id in any
     * copy from the hour before its start to the hour after its finish.
     *
     * Trip ids repeat every day the service runs, which is why sightings are filed by hour and
     * not kept as one list: Monday's sighting of a trip must not vouch for Tuesday's.
     *
     * Whether it was cancelled is asked of the lists kept over the same hours, and only when they
     * were kept both in the hour the trip was due to start and in the hour before. MARTA takes a
     * trip off the list once it was due to leave, so a list from later says nothing about it.
     */
    settleTrips(hour) {
        const day = this.dayIfAny(hour);
        if (!day || (day.method || 1) !== METHOD || !day.hours.includes(hour)) return;
        if (!day.tripHours) day.tripHours = [];
        if (day.tripHours.includes(hour)) return;

        const timetable = this.timetable;
        const hourMs = Date.parse(hour + ':00:00Z');
        const afterMs = hourMs + HOUR_MS;
        const clock = agencyClock(hourMs);

        const sightings = new Map();       // UTC hour -> Set of trip ids, or null if not watched
        const seenIn = key => {
            if (!sightings.has(key)) {
                const from = this.dayIfAny(key);
                const watched = from && (from.method || 1) === METHOD && from.seenTrips && from.seenTrips[key];
                sightings.set(key, watched ? unpackIds(watched) : null);
            }
            return sightings.get(key);
        };

        const lists = new Map();           // UTC hour -> date -> Set of trip ids, or null if not kept
        const listIn = key => {
            if (!lists.has(key)) {
                const from = this.dayIfAny(key);
                const kept = from && (from.method || 1) === METHOD && from.cancelledTrips && from.cancelledTrips[key];
                lists.set(key, kept
                    ? new Map(Object.entries(kept).map(([date, packed]) => [date, unpackIds(packed)])) : null);
            }
            return lists.get(key);
        };

        // Today's service, and yesterday's for the trips the timetable writes past midnight.
        const serviceDays = [clock.dateKey];
        if (!timetable.permissive) serviceDays.push(clock.previousDateKey);

        const ids = timetable.tripIds();
        for (const dateKey of serviceDays) {
            const active = timetable.activeOn(dateKey);
            const zeroMs = serviceDayStartMs(dateKey);
            for (let i = 0; i < ids.length; i++) {
                const start = timetable.tripStart[i];
                const end = timetable.tripEnd[i];
                if (start < 0 || end < start) continue;
                const endMs = zeroMs + end * 1000;
                if (endMs < hourMs || endMs >= afterMs) continue;
                const pattern = timetable.patterns[timetable.tripPattern[i]];
                if (!pattern.shape) continue;
                if (!timetable.permissive && !active.has(pattern.serviceId)) continue;

                const startMs = zeroMs + start * 1000;
                const firstHourMs = Math.floor(startMs / HOUR_MS) * HOUR_MS;
                let watched = true;
                let seen = false;
                for (let at = firstHourMs; watched && at <= afterMs; at += HOUR_MS) {
                    const inHour = seenIn(hourKey(at));
                    if (inHour === null) watched = false;
                    else if (inHour.has(ids[i])) seen = true;
                }
                if (!watched) continue;
                if (!seen) {
                    const early = seenIn(hourKey(firstHourMs - HOUR_MS));
                    seen = early !== null && early.has(ids[i]);
                }

                const period = periodOf(agencyClock((startMs + endMs) / 2).secondsOfDay);
                const group = this.group(day, pattern.group, pattern.route.shortName, pattern.directionId, pattern.headsign);
                const inPeriod = day.periods[period] || (day.periods[period] = zeros(NETWORK));
                this.bump(group, period, 'tripsDue');
                day.network.tripsDue = (day.network.tripsDue || 0) + 1;
                inPeriod.tripsDue = (inPeriod.tripsDue || 0) + 1;
                if (seen) {
                    this.bump(group, period, 'tripsSeen');
                    day.network.tripsSeen = (day.network.tripsSeen || 0) + 1;
                    inPeriod.tripsSeen = (inPeriod.tripsSeen || 0) + 1;
                }

                // ---- and was it cancelled
                if (!listIn(hourKey(firstHourMs)) || !listIn(hourKey(firstHourMs - HOUR_MS))) continue;
                // The feed dates a trip that leaves after midnight by the calendar, and the
                // timetable by the day before. The hours looked in keep other days' trips out.
                const startDate = agencyClock(startMs).dateKey;
                let listed = false;
                for (let at = firstHourMs - HOUR_MS; !listed && at <= afterMs; at += HOUR_MS) {
                    const byDate = listIn(hourKey(at));
                    listed = Boolean(byDate) && [startDate, dateKey, ''].some(date =>
                        byDate.has(date) && byDate.get(date).has(ids[i]));
                }
                const outcomes = ['checked'];
                if (seen) outcomes.push('checkedSeen');
                if (listed) outcomes.push(seen ? 'cancelledSeen' : 'cancelled');
                for (const name of outcomes) {
                    this.bump(group, period, name);
                    day.network[name] = (day.network[name] || 0) + 1;
                    inPeriod[name] = (inPeriod[name] || 0) + 1;
                }
            }
        }
        day.tripHours.push(hour);
        day.tripHours.sort();
        this.touched.add(day.date);
    }

    addCopy(day, takenAtMs, bytes, seenTrips = new Set()) {
        const { feed, skipped } = this.read(takenAtMs, bytes);
        if (!feed) {
            day.skipped[skipped] = (day.skipped[skipped] || 0) + 1;
            return;
        }
        const headerMs = feed.timestampMs;

        const snapshot = this.engine.ingest(feed);
        const clock = agencyClock(headerMs);
        const period = periodOf(agencyClock(takenAtMs).secondsOfDay);

        const groupFor = (key, route, direction, headsign) => this.group(day, key, route, direction, headsign);
        const bump = (group, name, by = 1) => this.bump(group, period, name, by);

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
            seenTrips.add(String(bus.tripId));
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
            // Of the buses reporting on a path: the ones counted as running, and the ones left
            // out as parked, waiting at a terminal or heading back.
            seenNow.running += route.vehicleCount;
            seenNow.setAside += route.layoverVehicles.length;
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
            day.network[name] = (day.network[name] || 0) + seenNow[name];
            inPeriod[name] = (inPeriod[name] || 0) + seenNow[name];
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

const hourKey = epochMs => new Date(epochMs).toISOString().slice(0, 13);
const hourBefore = hour => hourKey(Date.parse(hour + ':00:00Z') - HOUR_MS);

/**
 * One hour's lists of cancelled trips as they are written into a day's file: every trip that was
 * on any of them, by the date the feed gave it. Null when fewer than WATCHED_LISTS could be used.
 *
 * @returns {Object<string, Array<number|string>>|null} "YYYYMMDD" -> see packIds
 */
function readLists(lists) {
    const byDate = new Map();
    let usable = 0;
    for (const { atSeconds, bytes } of lists || []) {
        let list;
        try {
            list = decodeCancelledTrips(bytes);
        } catch {
            continue;
        }
        // MARTA's feed standing still, as with the copies. A feed that speaks of no trip at all
        // is not a day without cancellations: it is a feed with nothing in it.
        if (!list.trips || Math.abs(list.timestampMs - atSeconds * 1000) > MAX_FEED_LAG_MS) continue;
        usable++;
        for (const { tripId, startDate } of list.cancelled) {
            if (!byDate.has(startDate)) byDate.set(startDate, new Set());
            byDate.get(startDate).add(tripId);
        }
    }
    if (usable < WATCHED_LISTS) return null;
    return Object.fromEntries([...byDate].sort(([a], [b]) => a < b ? -1 : 1).map(([date, ids]) => [date, packIds(ids)]));
}

/**
 * The instant a service day's times are counted from: twelve hours before noon in Atlanta.
 *
 * That is midnight on every day but two. GTFS defines it this way so that "25:10:00" and
 * "01:30:00" mean one moment each on the nights the clocks change; counting from the wall
 * clock's midnight instead would count every trip due in between 1 and 2 AM twice in November
 * and never in March.
 *
 * @param {string} dateKey "YYYYMMDD"
 */
export function serviceDayStartMs(dateKey) {
    // Noon in Atlanta is 16:00 or 17:00 UTC; start from one and correct by what the clock says.
    const guess = Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(4, 6) - 1, +dateKey.slice(6, 8), 17);
    const noonMs = guess - (agencyClock(guess).secondsOfDay - 12 * 3600) * 1000;
    return noonMs - 12 * HOUR_MS;
}

/**
 * Trip ids as they are written into a day's file.
 *
 * MARTA's are eight-digit numbers issued in runs, so sorted and written as "the first, then the
 * step to each next one" they take about a third of the room. Ids that are not plain whole
 * numbers are written as they are.
 *
 * @param {Iterable<string>} ids
 * @returns {Array<number|string>}
 */
export function packIds(ids) {
    const list = [...ids];
    if (!list.every(id => /^(0|[1-9]\d{0,14})$/.test(id))) return list.sort();
    const numbers = list.map(Number).sort((a, b) => a - b);
    return numbers.map((value, i) => i === 0 ? value : value - numbers[i - 1]);
}

/** @returns {Set<string>} the ids packIds was given */
export function unpackIds(packed) {
    const out = new Set();
    if (!packed || !packed.length) return out;
    if (typeof packed[0] !== 'number') {
        for (const id of packed) out.add(String(id));
        return out;
    }
    let running = 0;
    for (const step of packed) out.add(String(running += step));
    return out;
}

/**
 * A day as text. One group per line, in route order, and one hour of trips per line, so a change
 * to the record shows up in a diff as the lines that changed and the file can be read without a
 * tool.
 */
export function serialiseDay(day) {
    const groups = Object.keys(day.groups).sort((a, b) =>
        a.localeCompare(b, 'en', { numeric: true }));
    const head = { ...day };
    delete head.groups;
    delete head.seenTrips;
    delete head.cancelledTrips;
    const lines = groups.map(key => '    ' + JSON.stringify(key) + ': ' + JSON.stringify(day.groups[key]));
    const byHour = (name, hours) => '  "' + name + '": {\n' + Object.keys(hours || {}).sort()
        .map(hour => '    ' + JSON.stringify(hour) + ': ' + JSON.stringify(hours[hour])).join(',\n') + '\n  }';
    return JSON.stringify(head, null, 2).replace(/\n}$/, ',\n  "groups": {\n' + lines.join(',\n') + '\n  },\n'
        + byHour('seenTrips', day.seenTrips)
        // Left out of a day from before the list was kept, whose file then does not change.
        + (day.cancelledTrips ? ',\n' + byHour('cancelledTrips', day.cancelledTrips) : '') + '\n}\n');
}
