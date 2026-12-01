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

    test('a bus standing mid-route under a trip that finished long ago is parked, not half of a bunch', () => {
        // 'old' is listed under the 06:00 trip. It is 08:00, and it has not moved.
        const engine = newEngine();
        const snapshots = [];
        for (let i = 0; i < 5; i++) {
            const t = T0 + i * 30;
            snapshots.push(engine.ingest(feed(t, [
                bus('old', 1000, 4000, t - 5),
                bus('behind', 1011, 4200 + i * 150, t - 5),
                bus('ahead', 1010, 7200 + i * 150, t - 5)
            ])));
        }
        assert.equal(snapshots[0].routes[0].status, 'SEVERE_BUNCHING', 'at first sight there is nothing to tell it by');
        const [route] = snapshots[4].routes;
        assert.deepEqual(route.parkedVehicles, ['old']);
        assert.deepEqual(route.layoverVehicles, ['old'], 'so the map greys it');
        assert.deepEqual(route.orderedVehicles, ['behind', 'ahead']);
        assert.equal(route.status, 'ON_SCHEDULE');
    });

    test('a bus a few minutes past its time, held at a red light, is still a bus', () => {
        // 08:06. The 07:30 trip was due in at 08:03:20; its bus is a kilometre short and stopped.
        const engine = newEngine();
        let snapshot;
        for (let i = 0; i < 5; i++) {
            const t = T0 + 360 + i * 30;
            snapshot = engine.ingest(feed(t, [bus('late', 1009, 9000, t - 5), bus('next', 1010, 6000 + i * 150, t - 5)]));
        }
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['next', 'late']);
        assert.deepEqual(snapshot.routes[0].layoverVehicles, []);
    });

    test('a bus heading back down the line under its old trip is left out', () => {
        const engine = newEngine();
        let snapshot;
        for (let i = 0; i < 3; i++) {
            const t = T0 + i * 30;
            snapshot = engine.ingest(feed(t, [
                bus('back', 1008, 8000 - i * 200, t - 5),        // the wrong way along the northbound path
                bus('behind', 1011, 4200 + i * 150, t - 5),
                bus('ahead', 1010, 7200 + i * 150, t - 5)
            ]));
        }
        assert.deepEqual(snapshot.routes[0].reversingVehicles, ['back']);
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['behind', 'ahead']);
        assert.equal(snapshot.routes[0].status, 'ON_SCHEDULE');
    });

    test('a bus shuffling about at a terminal outside its trip\'s times is waiting, not running', () => {
        const engine = newEngine();
        let snapshot;
        for (let i = 0; i < 3; i++) {
            const t = T0 + i * 30;
            snapshot = engine.ingest(feed(t, [
                bus('early', 1013, 30 + i * 60, t - 5),          // pulling up to its bay for the 08:10
                bus('done', 1007, 9800 + i * 60, t - 5),         // the 07:10, due in at 07:43, finding a space
                bus('leaving', 1012, 200 + i * 150, t - 5),      // the 08:00, on its way
                bus('ahead', 1011, 3200 + i * 150, t - 5)
            ]));
        }
        assert.deepEqual(snapshot.routes[0].layoverVehicles, ['done', 'early']);
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['leaving', 'ahead']);
        assert.equal(snapshot.routes[0].status, 'ON_SCHEDULE');
    });

    test('readings minutes apart still tell a bus arriving at the terminal from one parked there', () => {
        // A replay of archived copies: this pair is 190 seconds apart, more than the 150 the
        // engine looks back over. The bus is on time and has moved 300 m.
        const { shapesJson, timetableJson } = tinyFeed();
        const engine = new HeadwayEngine(new Timetable(timetableJson, decodeShapes(shapesJson)),
            { trackWindowMs: 150_000, keepMs: 300_000 });
        engine.ingest(feed(T0, [bus('arriving', 1009, 9500, T0 - 5), bus('next', 1010, 6500, T0 - 5)]));
        const t = T0 + 190;
        const snapshot = engine.ingest(feed(t, [bus('arriving', 1009, 9800, t - 5), bus('next', 1010, 6800, t - 5)]));
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['next', 'arriving']);
        assert.deepEqual(snapshot.routes[0].layoverVehicles, []);
    });

    test('a bus that drives back and sets off again at once is running, from its first reading', () => {
        const engine = newEngine();
        const at = (t, tripId, metres) => engine.ingest(feed(t, [
            bus('b', tripId, metres, t - 2), bus('lead', 1011, 3000 + (t - T0) * 5, t - 2)]));
        // Back down the northbound path under the 07:20 trip, which is long over...
        at(T0 - 60, 1008, 1600);
        at(T0 - 40, 1008, 1400);
        assert.deepEqual(at(T0 - 20, 1008, 1200).routes[0].reversingVehicles, ['b']);
        // ...and off again on the 08:00. Where it was on the old trip says nothing about this one.
        at(T0, 1012, 0);
        at(T0 + 20, 1012, 100);
        const [route] = at(T0 + 40, 1012, 200).routes;
        assert.deepEqual(route.reversingVehicles, []);
        assert.deepEqual(route.orderedVehicles, ['b', 'lead']);
    });

    test('a reading from before a long silence is not what a bus is measured against', () => {
        // A replay with a 50-minute hole in it. The bus is on the same trip number both sides of
        // the hole and further back along the path; whatever happened in between, that is not
        // evidence of it reversing now.
        const { shapesJson, timetableJson } = tinyFeed();
        const engine = new HeadwayEngine(new Timetable(timetableJson, decodeShapes(shapesJson)),
            { trackWindowMs: 150_000, keepMs: 300_000 });
        engine.ingest(feed(T0, [bus('a', 1016, 6000, T0 - 5), bus('c', 1015, 9000, T0 - 5)]));
        const t = T0 + 3000;
        const snapshot = engine.ingest(feed(t, [bus('a', 1016, 3000, t - 5), bus('c', 1017, 6000, t - 5)]));
        assert.deepEqual(snapshot.routes[0].reversingVehicles, []);
        assert.deepEqual(snapshot.routes[0].orderedVehicles, ['a', 'c']);
    });

    test('on a path that goes out and comes back along one road, the timetable says which pass a bus is on', () => {
        // The northbound path, redrawn: 2 km up the road and 2 km back down it. Every point on
        // it is passed twice, and the nearest point on the path cannot tell the passes apart.
        const { shapesJson, timetableJson } = tinyFeed();
        const scaled = (values, scale) => values.map((v, i) => Math.round(v * scale) - (i ? Math.round(values[i - 1] * scale) : 0));
        const out = [0, 1000, 2000, 1000, 0];
        shapesJson.shapes.N = {
            lat: scaled(out.map(latAt), 1e6), lon: scaled(out.map(() => BASE_LON), 1e6), d: scaled([0, 1000, 2000, 3000, 4000], 10)
        };
        const engine = new HeadwayEngine(new Timetable(timetableJson, decodeShapes(shapesJson)));
        // Both buses are 300 m up the road at 08:00. One is on the 08:00 trip, just setting off;
        // the other on the 07:30, due in at 08:03.
        engine.ingest(feed(T0, [bus('setting-off', 1012, 300, T0 - 5), bus('coming-in', 1009, 300, T0 - 5)]));
        const along = id => Math.round(engine.vehicles.get(id).track[0].distanceMetres);
        assert.equal(along('setting-off'), 300);
        assert.equal(along('coming-in'), 3700);
    });

    test('a direction signed two ways is named the same whichever bus was seen first', () => {
        // Saturday's northbound trips, here signed for somewhere else: one bus on each sign.
        const name = order => {
            const { shapesJson, timetableJson } = tinyFeed();
            timetableJson.patterns[1][4] = 'Eastside';
            const engine = new HeadwayEngine(new Timetable(timetableJson, decodeShapes(shapesJson)));
            const buses = { north: bus('n', 1010, 4000, T0 - 5), east: bus('e', 1115, 7000, T0 - 5) };
            return engine.ingest(feed(T0, order.map(key => buses[key]))).routes[0].headsign;
        };
        assert.equal(name(['north', 'east']), 'Eastside');
        assert.equal(name(['east', 'north']), 'Eastside');
    });

    test('an unknown trip still appears on the map under its route', () => {
        const engine = newEngine();
        const snapshot = engine.ingest(feed(T0, [bus('101', 424242, 4000, T0 - 5)]));
        assert.equal(snapshot.routes.length, 0);
        assert.equal(snapshot.vehicles[0].routeShortName, 'X', 'named from the feed\'s route id');
        assert.equal(snapshot.vehicles[0].headwayGroup, null);
    });
});
