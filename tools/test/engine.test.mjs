/*
 * End-to-end tests of the browser pipeline: encoded protobuf in, alerts out.
 *
 * Everything runs on the invented timetable in helpers.mjs - route X, 10 km due north, a bus every
 * 10 minutes at 5 m/s on weekdays - so the expected answer in each test is arithmetic:
 * correctly spaced buses are 3,000 m apart.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { decodeVehiclePositions } from '../../site/core/protobuf.js';
import { decodeShapes, Timetable } from '../../site/core/timetable.js';
import { HeadwayEngine } from '../../site/core/engine.js';
import { encodeFeed, tinyFeed, latAt, BASE_LON, edt } from './helpers.mjs';

function newEngine() {
    const { shapesJson, timetableJson } = tinyFeed();
    return new HeadwayEngine(new Timetable(timetableJson, decodeShapes(shapesJson)));
}

/** A northbound bus on its own trip, `metres` up the line. */
const bus = (id, tripId, metres, seconds, overrides = {}) =>
    ({ id, tripId: String(tripId), routeId: '9001', lat: latAt(metres), lon: BASE_LON, seconds, ...overrides });

const feed = (seconds, vehicles) => decodeVehiclePositions(encodeFeed(seconds, vehicles));

// 08:00 on Wednesday 15 July 2026, Atlanta time.
const T0 = edt('2026-07-15T08:00:00');

describe('engine', () => {
    test('two buses 300 m apart on a 10-minute route are flagged, and named', () => {
        const engine = newEngine();
        const snapshot = engine.ingest(feed(T0, [
            bus('101', 1010, 4000, T0 - 5),
            bus('102', 1011, 4300, T0 - 8),
            bus('103', 1012, 8000, T0 - 6)
        ]));

        const [route] = snapshot.routes;
        assert.equal(route.headwayGroup, 'X:0');
        assert.equal(route.headsign, 'Northside');
        assert.equal(route.vehicleCount, 3);
        assert.equal(route.scheduledHeadwaySeconds, 600);
        assert.ok(Math.abs(route.headwayRatio - 0.1) < 0.001, 'ratio is 300 / 3000');
        assert.equal(route.status, 'SEVERE_BUNCHING');
        assert.deepEqual(route.worstPairVehicles, ['101', '102']);

        assert.equal(snapshot.alerts.length, 1);
        assert.deepEqual(snapshot.alerts[0].vehicles, ['101', '102']);
        assert.equal(snapshot.vehicles.length, 3);
        assert.equal(snapshot.vehicles[0].routeShortName, 'X');
    });

    test('evenly spaced buses raise nothing', () => {
        const engine = newEngine();
        const snapshot = engine.ingest(feed(T0, [
            bus('101', 1010, 1500, T0 - 5), bus('102', 1011, 4500, T0 - 5), bus('103', 1012, 7500, T0 - 5)
        ]));
        assert.equal(snapshot.routes[0].status, 'ON_SCHEDULE');
        assert.equal(snapshot.alerts.length, 0);
    });

    test('opposite directions are never compared with each other', () => {
        const engine = newEngine();
        // Two buses at the same spot heading opposite ways: passing, not bunched.
        const snapshot = engine.ingest(feed(T0, [
            bus('101', 1010, 5000, T0 - 5),
            bus('201', 1170, 5000, T0 - 5)          // trip 1170 is southbound
        ]));
        assert.deepEqual(snapshot.routes.map(r => r.headwayGroup), ['X:0', 'X:1']);
        assert.ok(snapshot.routes.every(r => r.vehicleCount === 1 && r.status === null));
        assert.equal(snapshot.alerts.length, 0);
    });

    test('the same feed twice changes nothing', () => {
        const engine = newEngine();
        const vehicles = [bus('101', 1010, 4000, T0 - 5), bus('102', 1011, 4300, T0 - 8)];
        const first = engine.ingest(feed(T0, vehicles));
        const second = engine.ingest(feed(T0, vehicles));
        assert.equal(second, first, 'the very same snapshot object comes back');
        assert.equal(second.alerts[0].readings, 1);
    });

    test('one problem across many updates stays one alert, then clears on recovery', () => {
        const engine = newEngine();
        let snapshot;
        for (let i = 0; i < 5; i++) {
            const t = T0 + i * 30;
            snapshot = engine.ingest(feed(t, [
                bus('101', 1010, 4000 + i * 150, t - 5), bus('102', 1011, 4300 + i * 150, t - 5)
            ]));
        }
        assert.equal(snapshot.alerts.length, 1);
        assert.equal(snapshot.alerts[0].readings, 5);
        assert.equal(snapshot.alerts[0].startedAtMs, T0 * 1000);

        const t = T0 + 150;
        snapshot = engine.ingest(feed(t, [bus('101', 1010, 4600, t - 5), bus('102', 1011, 7600, t - 5)]));
        assert.equal(snapshot.alerts.length, 0);
        assert.equal(engine.alerts.recentHistory().length, 1);
    });

    test('a bus that stopped reporting does not hold a route in alert', () => {
        const engine = newEngine();
        // 102 last reported four minutes ago. It is still in the feed, but where it "is" is
        // history, and a gap measured against it would be fiction.
        const snapshot = engine.ingest(feed(T0, [
            bus('101', 1010, 4000, T0 - 5), bus('102', 1011, 4300, T0 - 240), bus('103', 1012, 7000, T0 - 5)
        ]));
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['101', '103']);
        assert.equal(snapshot.routes[0].status, 'ON_SCHEDULE');
        assert.equal(snapshot.vehicles.length, 3, 'it is still drawn on the map');
    });

    test('a bus long gone is dropped from the map entirely', () => {
        const engine = newEngine();
        engine.ingest(feed(T0, [bus('101', 1010, 4000, T0 - 5), bus('102', 1011, 6000, T0 - 5)]));
        const later = T0 + 400;
        const snapshot = engine.ingest(feed(later, [bus('101', 1010, 6000, later - 5)]));
        assert.deepEqual(snapshot.vehicles.map(v => v.vehicleId), ['101']);
    });

    test('a bus far off its route is shown but not measured', () => {
        const engine = newEngine();
        const snapshot = engine.ingest(feed(T0, [
            bus('101', 1010, 4000, T0 - 5),
            bus('102', 1011, 4300, T0 - 5, { lon: BASE_LON + 0.01 }),     // ~925 m east of the road
            bus('103', 1012, 7000, T0 - 5)
        ]));
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['101', '103']);
        assert.equal(snapshot.vehicles.find(v => v.vehicleId === '102').offRoute, true);
        assert.equal(snapshot.alerts.length, 0);
    });

    test('a bus parked at the terminal is layover, not half of a bunch', () => {
        const engine = newEngine();
        let snapshot;
        for (let i = 0; i < 3; i++) {
            const t = T0 + i * 30;
            snapshot = engine.ingest(feed(t, [
                bus('parked', 1013, 20, t - 5),                  // sitting at the start
                bus('leaving', 1012, 150 + i * 200, t - 5),      // pulling away from the same terminal
                bus('ahead', 1011, 3200 + i * 200, t - 5)
            ]));
        }
        assert.deepEqual(snapshot.routes[0].layoverVehicles, ['parked']);
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['leaving', 'ahead']);
        assert.equal(snapshot.routes[0].status, 'ON_SCHEDULE');
    });

    test('an unknown trip still appears on the map under its route', () => {
        const engine = newEngine();
        const snapshot = engine.ingest(feed(T0, [bus('101', 424242, 4000, T0 - 5)]));
        assert.equal(snapshot.routes.length, 0);
        assert.equal(snapshot.vehicles[0].routeShortName, 'X', 'named from the feed\'s route id');
        assert.equal(snapshot.vehicles[0].headwayGroup, null);
    });
});
