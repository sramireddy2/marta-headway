/*
 * Tests for the browser-side maths in site/core. Run with `npm test` - Node's built-in runner,
 * no dependencies.
 *
 * These modules are ports of Java classes that already have tests, so the cases here are chosen
 * for the ways a PORT goes wrong: integer width, time zones, sort order, and the encoding the two
 * sides share.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { decodeVehiclePositions, decodeCancelledTrips, trimTripUpdates } from '../../site/core/protobuf.js';
import { project, projectNear } from '../../site/core/geometry.js';
import { decodeShapes, Timetable, agencyClock } from '../../site/core/timetable.js';
import { computeGaps, compareToSchedule, statusFromRatio, isLayover, median } from '../../site/core/gaps.js';
import { AlertTracker, isWorse, durationSeconds } from '../../site/core/episodes.js';
import { encodeFeed, encodeTripUpdates, pb, tinyFeed, latAt, BASE_LON, edt } from './helpers.mjs';

const near = (actual, expected, tolerance, message) =>
    assert.ok(Math.abs(actual - expected) <= tolerance,
        (message || 'value') + ': expected ' + expected + ' +/- ' + tolerance + ', got ' + actual);

describe('cancelled trips', () => {
    const AT = 1_800_000_000;
    const feed = encodeTripUpdates(AT, [
        { tripId: '12164726', date: '20261226', cancelled: true },
        { tripId: '12164727', date: '20261226' },
        { tripId: '12190898', cancelled: true }
    ]);
    const cancelled = [{ tripId: '12164726', startDate: '20261226' }, { tripId: '12190898', startDate: '' }];

    test('are read from the trip updates feed, with the day each is for', () => {
        assert.deepEqual(decodeCancelledTrips(feed), { timestampMs: AT * 1000, trips: 3, cancelled });
    });

    test('are all still there once the feed is trimmed, and the predictions are not', () => {
        const small = trimTripUpdates(feed);
        assert.deepEqual(decodeCancelledTrips(small), { timestampMs: AT * 1000, trips: 3, cancelled });
        assert.ok(small.length < feed.length / 5, small.length + ' of ' + feed.length + ' bytes');
        assert.deepEqual(trimTripUpdates(small), small, 'trimming twice changes nothing');
    });

    test('fields nobody asked for, and a trip that is not first, are stepped over', () => {
        const trip = [...pb.stringField(1, '7'), ...pb.varintField(4, 3), ...pb.floatField(9, 1.5)];
        const odd = new Uint8Array([
            ...pb.varintField(15, 300), ...pb.messageField(1, pb.varintField(3, AT)),
            ...pb.messageField(2, [...pb.floatField(20, 2), ...pb.messageField(3, [...pb.varintField(4, 99), ...pb.messageField(1, trip)])]),
            ...pb.messageField(2, pb.messageField(4, pb.stringField(1, 'a vehicle, not a trip update')))]);
        assert.deepEqual(decodeCancelledTrips(trimTripUpdates(odd)).cancelled, [{ tripId: '7', startDate: '' }]);
    });

    test('half a download, a web page and an empty answer are refused, not read as "none"', () => {
        assert.throws(() => trimTripUpdates(feed.subarray(0, feed.length - 40)));
        assert.throws(() => trimTripUpdates(new TextEncoder().encode('<html><body>Service unavailable</body></html>')));
        assert.throws(() => trimTripUpdates(new Uint8Array(0)), /no header/);
    });
});

describe('protobuf decoder', () => {
    test('reads the recorded MARTA feed the Java tests use', () => {
        const bytes = readFileSync(new URL(
            '../../headway-ingest/src/test/resources/marta-vehiclepositions-sample.pb', import.meta.url));
        const feed = decodeVehiclePositions(new Uint8Array(bytes));

        assert.equal(new Date(feed.timestampMs).toISOString(), '2026-08-14T21:00:09.000Z');
        assert.equal(feed.vehicles.length, 186);
        for (const bus of feed.vehicles) {
            assert.ok(bus.vehicleId && bus.routeId, 'every bus has an id and a route');
            assert.ok(bus.latitude > 33 && bus.latitude < 35, 'latitude is in metro Atlanta');
            assert.ok(bus.longitude > -86 && bus.longitude < -83, 'longitude is in metro Atlanta');
            assert.ok(bus.timestampMs > 1.7e12, 'timestamp is a real epoch, not a 32-bit wrap');
        }
    });

    test('a timestamp past 2038 survives, so the varint is not being read as 32 bits', () => {
        const seconds = 2 ** 31 + 12345;
        const feed = decodeVehiclePositions(encodeFeed(seconds,
            [{ id: 'a', tripId: 't', routeId: 'r', lat: 33.7, lon: -84.4, seconds }]));
        assert.equal(feed.timestampMs, seconds * 1000);
        assert.equal(feed.vehicles[0].timestampMs, seconds * 1000);
    });

    test('skips buses with no position or no route, and falls back to the feed time', () => {
        const feed = decodeVehiclePositions(encodeFeed(1_800_000_000, [
            { id: 'ok', tripId: 't1', routeId: '15', lat: 33.75, lon: -84.39, seconds: 1_799_999_990, speed: 8.5 },
            { id: 'no-fix', tripId: 't2', routeId: '15', noPosition: true },
            { id: 'no-route', tripId: 't3', routeId: '', lat: 33.75, lon: -84.39 },
            { id: 'no-time', tripId: 't4', routeId: '15', lat: 33.76, lon: -84.39 }
        ]));
        assert.deepEqual(feed.vehicles.map(v => v.vehicleId), ['ok', 'no-time']);
        assert.equal(feed.vehicles[0].tripId, 't1');
        near(feed.vehicles[0].speedMetersPerSecond, 8.5, 1e-6);
        assert.equal(feed.vehicles[1].timestampMs, 1_800_000_000_000, 'uses the header time');
    });

    test('steps over fields it does not know, of every wire type', () => {
        const extra = [
            ...pb.varintField(3, 7),                     // current_stop_sequence
            ...pb.stringField(7, 'stop-123'),            // stop_id
            ...pb.floatField(14, 1.5),                   // an invented 32-bit field
            ...[(15 * 8 + 1), 1, 2, 3, 4, 5, 6, 7, 8]    // an invented 64-bit field
        ];
        const feed = decodeVehiclePositions(encodeFeed(1_800_000_000,
            [{ id: 'a', tripId: 't', routeId: 'r', lat: 33.7, lon: -84.4, seconds: 1_800_000_000, extra }]));
        assert.equal(feed.vehicles.length, 1);
        assert.equal(feed.vehicles[0].vehicleId, 'a');
    });

    test('a truncated download throws instead of returning half a fleet', () => {
        const whole = encodeFeed(1_800_000_000,
            [{ id: 'a', tripId: 't', routeId: 'r', lat: 33.7, lon: -84.4, seconds: 1_800_000_000 }]);
        assert.throws(() => decodeVehiclePositions(whole.subarray(0, whole.length - 5)));
    });
});

describe('projection', () => {
    const { shapesJson } = tinyFeed();
    const north = decodeShapes(shapesJson).get('N');

    test('the shared number encoding round-trips to within its rounding', () => {
        assert.equal(north.lat.length, 5);
        assert.equal(north.length, 10000);
        near(north.lat[4], latAt(10000), 1e-6);
        assert.deepEqual([...north.dist], [0, 2500, 5000, 7500, 10000]);
    });

    test('a point beside the road lands on it, at the right distance along', () => {
        // 3,210 m up the line and about 46 m east of it.
        const p = project(north, latAt(3210), BASE_LON + 0.0005);
        near(p.distanceAlongRouteMetres, 3210, 0.5);
        near(p.crossTrackMetres, 46.2, 0.5);
        assert.equal(p.segmentIndex, 1);
    });

    test('a point past the end clamps to the end rather than extending the road', () => {
        near(project(north, latAt(10400), BASE_LON).distanceAlongRouteMetres, 10000, 0.01);
        near(project(north, latAt(-300), BASE_LON).distanceAlongRouteMetres, 0, 0.01);
    });

    test('on an out-and-back street, the hint picks the pass the bus is actually on', () => {
        // North 1,000 m, then straight back down the same street: every point is on the path twice.
        const loop = {
            id: 'LOOP',
            lat: Float64Array.from([latAt(0), latAt(1000), latAt(0)]),
            lon: Float64Array.from([BASE_LON, BASE_LON, BASE_LON]),
            dist: Float64Array.from([0, 1000, 2000]),
            length: 2000
        };
        near(projectNear(loop, latAt(400), BASE_LON, 350, 200).distanceAlongRouteMetres, 400, 0.5);
        near(projectNear(loop, latAt(400), BASE_LON, 1550, 200).distanceAlongRouteMetres, 1600, 0.5);
    });
});

describe('timetable', () => {
    const { shapesJson, timetableJson } = tinyFeed();
    const timetable = new Timetable(timetableJson, decodeShapes(shapesJson));
    const at = (dateKey, previousDateKey, hours) =>
        timetable.scheduledFor('X:0', { dateKey, previousDateKey, secondsOfDay: hours * 3600 });

    test('resolves a live trip id to its route, direction and path', () => {
        const pattern = timetable.resolve('1000');
        assert.equal(pattern.group, 'X:0');
        assert.equal(pattern.headsign, 'Northside');
        assert.equal(pattern.shape.id, 'N');
        assert.equal(timetable.resolve(1165).group, 'X:1', 'numbers and strings both work');
        assert.equal(timetable.resolve('999999'), null);
        assert.equal(timetable.resolve(null), null);
    });

    test('finds a route by either id the live feed might use', () => {
        assert.equal(timetable.routeFor('X').longName, 'Example Street');
        assert.equal(timetable.routeFor('9001').shortName, 'X');
        assert.equal(timetable.routeFor('nope'), null);
    });

    test('weekday headway is 10 minutes at 5 m/s, so buses belong 3 km apart', () => {
        const s = at('20260715', '20260714', 8);      // a Wednesday
        assert.equal(s.headwaySeconds, 600);
        near(s.averageSpeedMps, 5, 1e-9);
        near(s.expectedSpacingMetres, 3000, 1e-6);
    });

    test('Saturday uses the Saturday service, not weekday trips folded in', () => {
        assert.equal(at('20260718', '20260717', 12).headwaySeconds, 1800);
    });

    test('a holiday exception swaps the service for that one date', () => {
        assert.deepEqual([...timetable.activeOn('20260704')], ['HOL']);
        // 12:30, so that both the 12:00 and 13:00 departures fall inside the 45-minute window.
        assert.equal(at('20260704', '20260703', 12.5).headwaySeconds, 3600);
    });

    test('a day with no service says nothing rather than borrowing another day', () => {
        assert.equal(at('20260719', '20260718', 12), null);      // Sunday; Saturday ended at 22:00
    });

    test('after midnight, the buses still running belong to yesterday', () => {
        // 00:30 on Saturday. Friday's weekday service runs until 25:00, written as 24:10, 24:20...
        // Saturday's own first trip is not until 06:00.
        const s = at('20260718', '20260717', 0.5);
        assert.equal(s.headwaySeconds, 600);
        // 01:30: Friday's service has ended, and nothing else is near.
        assert.equal(at('20260718', '20260717', 1.9), null);
    });

    test('one path in a direction is not flagged as mixed', () => {
        assert.equal(at('20260715', '20260714', 8).mixedPaths, false);
    });

    test('branches leaving different terminals minutes apart are flagged, not read as frequent service', () => {
        // The route 89 case: two branches, each every 30 minutes, timed 4 minutes apart at their
        // own first stops. The naive median gap is 4 minutes.
        const { shapesJson, timetableJson } = tinyFeed();
        shapesJson.shapes.B = shapesJson.shapes.N;
        timetableJson.patterns = [[0, 0, 'N', 'WK', 'Northside'], [0, 0, 'B', 'WK', 'Northside']];
        const starts = [[7.5, 0], [7.5 + 4 / 60, 1], [8, 0], [8 + 2 / 60, 1], [8.5, 0], [8.5 + 3 / 60, 1]];
        timetableJson.trips = {
            numericIds: true,
            id: starts.map((_, i) => i === 0 ? 500 : 1),
            p: starts.map(([, pattern]) => pattern),
            s: starts.map(([hours]) => Math.round(hours * 3600)),
            e: starts.map(([hours]) => Math.round(hours * 3600) + 2000)
        };
        const branching = new Timetable(timetableJson, decodeShapes(shapesJson));
        const s = branching.scheduledFor('X:0',
            { dateKey: '20260715', previousDateKey: '20260714', secondsOfDay: 8 * 3600 });
        assert.equal(s.headwaySeconds, 240, 'the naive answer really is 4 minutes');
        assert.equal(s.mixedPaths, true);

        const gaps = computeGaps([
            { vehicleId: 'A', distanceMetres: 1000, timestampMs: 1 },
            { vehicleId: 'B', distanceMetres: 8000, timestampMs: 1 }]);
        const verdict = compareToSchedule(gaps, s);
        assert.equal(verdict.status, null, 'no verdict against an untrustworthy schedule');
        assert.equal(verdict.scheduledHeadwaySeconds, null, 'and no made-up frequency either');
        assert.equal(verdict.mixedPaths, true);
    });

    test('the timetable knows when it has expired', () => {
        assert.equal(timetable.covers('20260715'), true);
        assert.equal(timetable.covers('20270115'), false);
        // Run out is not the same as not begun: only the first is worth waiting on.
        assert.equal(timetable.endsBefore('20270115'), true);
        assert.equal(timetable.endsBefore('20260715'), false);
        assert.equal(timetable.endsBefore('20260115'), false);
    });

    test('an unknown file format fails loudly', () => {
        assert.throws(() => new Timetable({ ...timetableJson, v: 99 }, new Map()), /format 99/);
        assert.throws(() => decodeShapes({ ...shapesJson, v: 99 }), /format 99/);
    });

    test('the Atlanta clock is right in summer and winter, whatever zone the reader is in', () => {
        // 12:00 UTC is 08:00 in July (EDT) and 07:00 in December (EST).
        assert.deepEqual(agencyClock(Date.parse('2026-07-01T12:00:00Z')),
            { dateKey: '20260701', previousDateKey: '20260630', secondsOfDay: 8 * 3600 });
        assert.deepEqual(agencyClock(Date.parse('2026-12-01T12:00:00Z')),
            { dateKey: '20261201', previousDateKey: '20261130', secondsOfDay: 7 * 3600 });
        // 03:30 UTC on the 1st is still 23:30 on the 30th in Atlanta.
        assert.deepEqual(agencyClock(Date.parse('2026-07-01T03:30:00Z')),
            { dateKey: '20260630', previousDateKey: '20260629', secondsOfDay: 23 * 3600 + 1800 });
        assert.equal(edt('2026-07-01T08:00:00') * 1000, Date.parse('2026-07-01T12:00:00Z'));
    });
});

describe('where now stands against a trip', () => {
    const { shapesJson, timetableJson } = tinyFeed();
    const timetable = new Timetable(timetableJson, decodeShapes(shapesJson));
    const at = (hours, minutes = 0) => ({ secondsOfDay: hours * 3600 + minutes * 60 });

    test('running, not yet due out, and long finished', () => {
        assert.deepEqual(timetable.tripTiming('1010', at(8)), { beforeStart: 0, afterEnd: 0, fraction: 0.6 },
            '07:40 to 08:13:20, so 1,200 of its 2,000 seconds have gone');
        assert.deepEqual(timetable.tripTiming('1013', at(8)), { beforeStart: 600, afterEnd: 0, fraction: 0 }, 'leaves at 08:10');
        assert.deepEqual(timetable.tripTiming('1000', at(8)), { beforeStart: 0, afterEnd: 5200, fraction: 1 }, 'due in at 06:33:20');
    });

    test('a trip written past midnight is read on the day before', () => {
        // The last weekday trip is written as 25:00 to 25:33:20. At 00:50 it is ten minutes off.
        assert.deepEqual(timetable.tripTiming('1114', at(0, 50)), { beforeStart: 600, afterEnd: 0, fraction: 0 });
        assert.deepEqual(timetable.tripTiming('1114', at(1, 10)), { beforeStart: 0, afterEnd: 0, fraction: 0.3 });
    });

    test('a trip the timetable has never heard of has no times', () => {
        assert.equal(timetable.tripTiming('424242', at(8)), null);
        assert.equal(timetable.tripTiming(null, at(8)), null);
    });
});

describe('gaps', () => {
    const sighting = (vehicleId, distanceMetres, timestampMs, shapeLengthMetres) =>
        ({ vehicleId, distanceMetres, timestampMs, shapeLengthMetres });

    test('a bus is never measured against itself a few seconds earlier', () => {
        // Four sightings each of two buses 3 km apart. Without the dedupe the smallest "gap"
        // would be the 150 m a bus moved between polls, and the route would read as bunched.
        const sightings = [];
        for (let i = 0; i < 4; i++) {
            sightings.push(sighting('A', 2000 + i * 150, 1000 + i * 15000));
            sightings.push(sighting('B', 5000 + i * 150, 1000 + i * 15000));
        }
        const result = computeGaps(sightings, 10000);
        assert.equal(result.vehicleCount, 2);
        assert.deepEqual(result.gapsMetres, [3000]);
        assert.deepEqual(result.orderedVehicles, ['A', 'B']);
    });

    test('orders by position along the route, breaking ties by id', () => {
        const result = computeGaps([
            sighting('9', 4000, 1), sighting('10', 4000, 1), sighting('2', 1000, 1), sighting('7', 9000, 1)
        ]);
        assert.deepEqual(result.orderedVehicles, ['2', '10', '9', '7']);     // "10" < "9" as text
        assert.deepEqual(result.gapsMetres, [3000, 0, 5000]);
        assert.equal(result.minGapMetres, 0);
        assert.equal(result.maxGapMetres, 5000);
        assert.equal(result.medianGapMetres, 3000);
    });

    test('parked at a terminal is layover; stopped at a red light mid-route is not', () => {
        assert.equal(isLayover(5, 100, 10000), true);
        assert.equal(isLayover(5, 9900, 10000), true);
        assert.equal(isLayover(5, 5000, 10000), false, 'stationary mid-route still counts');
        assert.equal(isLayover(80, 100, 10000), false, 'moving near a terminal still counts');

        const result = computeGaps([
            sighting('parked', 30, 1), sighting('parked', 38, 2),
            sighting('moving', 4000, 1), sighting('moving', 4200, 2),
            sighting('other', 7000, 1), sighting('other', 7200, 2)
        ], 10000);
        assert.deepEqual(result.layoverVehicles, ['parked']);
        assert.deepEqual(result.orderedVehicles, ['moving', 'other']);
    });

    test('a short-turn bus is judged against the end of its own path', () => {
        // Parked 6 km along - mid-route for the 10 km variant, the terminal of its own 6 km one.
        const result = computeGaps([
            sighting('short', 5990, 1, 6000), sighting('short', 5992, 2, 6000),
            sighting('long', 3000, 1, 10000), sighting('long', 3300, 2, 10000)
        ], 10000);
        assert.deepEqual(result.layoverVehicles, ['short']);
    });

    test('nothing in, nothing out', () => {
        assert.equal(computeGaps([]).vehicleCount, 0);
        assert.equal(computeGaps(null).minGapMetres, null);
        assert.equal(median([]), null);
        assert.equal(median([4, 1, 3, 2]), 2.5);
    });

    test('status thresholds match the Java enum exactly, including the boundaries', () => {
        assert.equal(statusFromRatio(0.25), 'SEVERE_BUNCHING');
        assert.equal(statusFromRatio(0.26), 'BUNCHING');
        assert.equal(statusFromRatio(0.50), 'BUNCHING');
        assert.equal(statusFromRatio(0.51), 'ON_SCHEDULE');
        assert.equal(statusFromRatio(1.49), 'ON_SCHEDULE');
        assert.equal(statusFromRatio(1.50), 'GAPPING');
        assert.equal(statusFromRatio(2.50), 'SEVERE_GAPPING');
    });

    test('the tightest pair decides the status and is named', () => {
        const gaps = computeGaps([
            sighting('A', 1000, 1), sighting('B', 1600, 1), sighting('C', 6000, 1)
        ]);
        const scheduled = { headwaySeconds: 600, averageSpeedMps: 5, expectedSpacingMetres: 3000 };
        const result = compareToSchedule(gaps, scheduled);
        near(result.headwayRatio, 0.2, 1e-9);
        assert.equal(result.status, 'SEVERE_BUNCHING');
        assert.deepEqual(result.worstPairVehicles, ['A', 'B']);
        near(result.observedHeadwaySeconds, 120, 1e-9);
    });

    test('one bus has no status, but its route still has a scheduled frequency', () => {
        const scheduled = { headwaySeconds: 600, averageSpeedMps: 5, expectedSpacingMetres: 3000 };
        const result = compareToSchedule(computeGaps([sighting('A', 1000, 1)]), scheduled);
        assert.equal(result.status, null);
        assert.equal(result.scheduledHeadwaySeconds, 600);
        assert.equal(compareToSchedule(computeGaps([sighting('A', 1000, 1)]), null).scheduledHeadwaySeconds, null);
    });
});

describe('alert episodes', () => {
    const reading = (status, ratio, atMs, extra = {}) => ({
        headwayGroup: 'X:0', routeShortName: 'X', routeLongName: 'Example Street', headsign: 'Northside',
        observedAtMs: atMs, status, headwayRatio: ratio, minGapMetres: ratio * 3000,
        expectedSpacingMetres: 3000, scheduledHeadwaySeconds: 600, worstPairVehicles: ['A', 'B'], ...extra
    });

    test('six readings of one problem are one alert, not six', () => {
        const tracker = new AlertTracker();
        assert.equal(tracker.observe(reading('BUNCHING', 0.4, 0)), 'OPENED');
        for (let i = 1; i < 6; i++) {
            assert.equal(tracker.observe(reading('BUNCHING', 0.4, i * 30000)), 'CONTINUED');
        }
        const open = tracker.openEpisodes();
        assert.equal(open.length, 1);
        assert.equal(open[0].readings, 6);
        assert.equal(durationSeconds(open[0]), 150);
    });

    test('remembers the worst it got while reporting what it is now', () => {
        const tracker = new AlertTracker();
        tracker.observe(reading('BUNCHING', 0.4, 0));
        assert.equal(tracker.observe(reading('SEVERE_BUNCHING', 0.1, 30000)), 'ESCALATED');
        tracker.observe(reading('BUNCHING', 0.45, 60000));
        const [episode] = tracker.openEpisodes();
        assert.equal(episode.worstStatus, 'SEVERE_BUNCHING');
        assert.equal(episode.status, 'BUNCHING');
        near(episode.worstRatio, 0.1, 1e-9);
    });

    test('recovery closes it and files it in history', () => {
        const tracker = new AlertTracker();
        tracker.observe(reading('GAPPING', 1.8, 0));
        assert.equal(tracker.observe(reading('ON_SCHEDULE', 1.0, 60000)), 'CLEARED');
        assert.equal(tracker.openEpisodes().length, 0);
        assert.equal(tracker.recentHistory()[0].endedAtMs, 60000);
        assert.equal(tracker.observe(reading('ON_SCHEDULE', 1.0, 90000)), 'NONE');
    });

    test('a route that goes silent is swept, but not before the linger', () => {
        const tracker = new AlertTracker();
        tracker.observe(reading('BUNCHING', 0.4, 0));
        assert.equal(tracker.sweep(170000, 180000).length, 0);
        assert.equal(tracker.sweep(181000, 180000).length, 1);
        assert.equal(tracker.openEpisodes().length, 0);
    });

    test('an out-of-order reading cannot drag an episode backwards', () => {
        const tracker = new AlertTracker();
        tracker.observe(reading('BUNCHING', 0.4, 60000));
        tracker.observe(reading('SEVERE_BUNCHING', 0.1, 30000));
        assert.equal(tracker.openEpisodes()[0].worstStatus, 'BUNCHING');
    });

    test('severity is not enum order: a long gap is not "worse" than buses running together', () => {
        assert.equal(isWorse('SEVERE_BUNCHING', 0.1, 'GAPPING', 1.6), true);
        assert.equal(isWorse('GAPPING', 1.6, 'SEVERE_BUNCHING', 0.1), false);
        assert.equal(isWorse('BUNCHING', 0.3, 'BUNCHING', 0.45), true, 'further from 1.0 is worse');
    });

    test('worst first, then longest-running', () => {
        const tracker = new AlertTracker();
        tracker.observe(reading('BUNCHING', 0.4, 0, { headwayGroup: 'A:0' }));
        tracker.observe(reading('SEVERE_GAPPING', 3, 5000, { headwayGroup: 'B:0' }));
        tracker.observe(reading('BUNCHING', 0.4, 2000, { headwayGroup: 'C:0' }));
        assert.deepEqual(tracker.openEpisodes().map(e => e.headwayGroup), ['B:0', 'A:0', 'C:0']);
    });
});
