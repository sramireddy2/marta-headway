/*
 * Directions served by more than one path: branches, short-turns, and the buses on them.
 *
 * The invented network, in metres east and north of a base point. Every trip runs at 5 m/s.
 *
 *   Route Y, direction 0 - two branches joining a trunk:
 *
 *        (0, 5000)  end of the trunk
 *            |
 *            |  trunk, 5 km, shared
 *            |
 *   B -------+ (0, 0)  the junction
 *  (-8000, 0)|
 *            |  branch A, 5 km
 *        (0, -5000)
 *
 *     path A  (0,-5000) -> junction -> (0,5000)   10 km, every 30 min from 06:00
 *     path B  (-8000,0) -> junction -> (0,5000)   13 km, every 30 min from 06:05
 *
 *     A reaches the junction 1,000 s after it starts and B 1,600 s after, so on the trunk they
 *     alternate exactly 15 minutes apart - and correctly spaced trunk buses are 4,500 m apart.
 *     At their own first stops they leave 5 minutes apart, which is the trap.
 *
 *   Route W, direction 0 - a short-turn:
 *
 *     path L  (3000,0) -> (3000,10000)   10 km, every 30 min from 06:00
 *     path S  (3000,0) -> (3000,5000)     5 km, every 30 min from 06:15
 *
 *     Every 15 minutes on the first half, every 30 on the second.
 *
 *   Route V, direction 0 - a path that uses one street twice:
 *
 *     path P1  straight up a street, 4 km, every 40 min from 06:00
 *     path P2  up the same street 3 km, round a block, back onto it at 2 km and on to the end;
 *              7 km, every 40 min from 06:20
 *
 *     P2 drives the stretch between 2 km and 3 km twice. Its first pass is in step with P1, so
 *     a place on that stretch sees a bus every 20 minutes - if the right pass is used.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { decodeVehiclePositions } from '../../site/core/protobuf.js';
import { decodeShapes, Timetable } from '../../site/core/timetable.js';
import { HeadwayEngine } from '../../site/core/engine.js';
import { sharedRuns, SharedPaths, pointAt } from '../../site/core/shared.js';
import { project } from '../../site/core/geometry.js';
import { encodeFeed, BASE_LAT, BASE_LON, METRES_PER_DEGREE_LAT, edt } from './helpers.mjs';

const METRES_PER_DEGREE_LON = METRES_PER_DEGREE_LAT * Math.cos(BASE_LAT * Math.PI / 180);
const SPEED = 5;

const PATHS = {
    A: [[0, -5000], [0, 0], [0, 5000]],
    B: [[-8000, 0], [0, 0], [0, 5000]],
    L: [[3000, 0], [3000, 5000], [3000, 10000]],
    S: [[3000, 0], [3000, 5000]],
    P1: [[6005, 0], [6005, 4000]],
    P2: [[6000, 0], [6000, 3000], [6500, 3000], [6500, 2000], [6005, 2000], [6005, 4000]],
    // Crosses the trunk at right angles without sharing any of it.
    CROSSING: [[-2000, 2500], [2000, 2500]]
};

function deltas(values, scale) {
    let previous = 0;
    return values.map(v => {
        const rounded = Math.round(v * scale);
        const delta = rounded - previous;
        previous = rounded;
        return delta;
    });
}

function lengthsOf(points) {
    const d = [0];
    for (let i = 1; i < points.length; i++) {
        d.push(d[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
    }
    return d;
}

/** @param {object} [timing] optional timing curves, as the exporter writes them */
function network(timing) {
    const shapes = {};
    for (const [id, points] of Object.entries(PATHS)) {
        shapes[id] = {
            lat: deltas(points.map(p => BASE_LAT + p[1] / METRES_PER_DEGREE_LAT), 1e6),
            lon: deltas(points.map(p => BASE_LON + p[0] / METRES_PER_DEGREE_LON), 1e6),
            d: deltas(lengthsOf(points), 10)
        };
    }
    const shapesJson = { v: 1, degreeScale: 1e6, distanceScale: 10, toleranceMetres: 2.5, shapes };

    const patterns = [];
    const ids = [];
    const p = [];
    const s = [];
    const e = [];
    const firstTrip = {};
    let nextId = 5000;
    const add = (routeIndex, shapeId, headsign, firstStart, every = 1800) => {
        const pattern = patterns.push([routeIndex, 0, shapeId, 'WK', headsign]) - 1;
        const length = lengthsOf(PATHS[shapeId]).at(-1);
        firstTrip[shapeId] = nextId;
        for (let start = firstStart; start <= 22 * 3600; start += every) {
            ids.push(nextId++);
            p.push(pattern);
            s.push(start);
            e.push(start + length / SPEED);
        }
    };
    add(0, 'A', 'Trunk End', 6 * 3600);
    add(0, 'B', 'Trunk End', 6 * 3600 + 300);
    add(1, 'L', 'Far End', 6 * 3600);
    add(1, 'S', 'Half Way', 6 * 3600 + 900);
    add(2, 'P1', 'Top', 6 * 3600, 2400);
    add(2, 'P2', 'Top', 6 * 3600 + 1200, 2400);

    const timetableJson = {
        v: 1,
        generatedAt: '2026-06-01T00:00:00Z',
        feedLastModified: '2026-06-01T00:00:00Z',
        validFrom: '20260601',
        validTo: '20261231',
        routes: [
            { i: '9100', s: 'Y', l: 'Branch Road', c: '' },
            { i: '9200', s: 'W', l: 'Short Turn Street', c: '' },
            { i: '9300', s: 'V', l: 'Twice Street', c: '' }
        ],
        patterns,
        trips: { numericIds: true, id: deltas(ids, 1), p, s, e },
        calendar: { permissive: false, weekly: [['WK', 0b11111, '20260601', '20261231']], added: {}, removed: {} }
    };
    if (timing) timetableJson.timing = timing;

    const decoded = decodeShapes(shapesJson);
    return { timetable: new Timetable(timetableJson, decoded), shapes: decoded, firstTrip };
}

// 08:00 on Wednesday 15 July 2026, Atlanta time.
const T0 = edt('2026-07-15T08:00:00');
const CLOCK = { dateKey: '20260715', previousDateKey: '20260714', secondsOfDay: 8 * 3600 };

const near = (actual, expected, tolerance, message) =>
    assert.ok(Math.abs(actual - expected) <= tolerance, `${message || 'value'}: ${actual} is not within ${tolerance} of ${expected}`);

describe('shared stretches of two paths', () => {
    const { shapes } = network();

    test('two branches share their trunk and nothing else', () => {
        const runs = sharedRuns(shapes.get('A'), shapes.get('B'));
        assert.equal(runs.length, 1);
        near(runs[0].from0, 5000, 60, 'trunk starts 5 km along A');
        near(runs[0].from1, 10000, 1, 'and runs to its end');
        near(runs[0].onto0, 8000, 60, 'which is 8 km along B');
        near(runs[0].onto1, 13000, 1);
    });

    test('a short-turn shares all of itself with the full path', () => {
        const [run, ...others] = sharedRuns(shapes.get('S'), shapes.get('L'));
        assert.equal(others.length, 0);
        near(run.from0, 0, 1);
        near(run.from1, 5000, 1);
        near(run.onto1, 5000, 60);
    });

    test('two roads that only cross share nothing', () => {
        assert.deepEqual(sharedRuns(shapes.get('CROSSING'), shapes.get('A')), []);
        assert.deepEqual(sharedRuns(shapes.get('A'), shapes.get('CROSSING')), []);
    });

    test('a position on the trunk carries over to the other path; one on a branch does not', () => {
        const shared = new SharedPaths();
        const a = shapes.get('A');
        const b = shapes.get('B');

        const [lat, lon] = pointAt(a, 7000);                // 2 km up the trunk
        near(shared.carry(a, b, 7000, lat, lon), 10000, 2, '2 km up the trunk is 10 km along B');

        const [branchLat, branchLon] = pointAt(a, 2000);    // still on branch A
        assert.equal(shared.carry(a, b, 2000, branchLat, branchLon), null);
    });
});

describe('the timetable at a place', () => {
    const { timetable, shapes } = network();
    const at = (group, shapeId, metres) => {
        const [lat, lon] = pointAt(shapes.get(shapeId), metres);
        return timetable.scheduledAt(group, CLOCK, lat, lon);
    };

    test('first-stop departures make two half-hourly branches look like a bus every 5 minutes', () => {
        const naive = timetable.scheduledFor('Y:0', CLOCK);
        assert.equal(naive.mixedPaths, true);
        assert.notEqual(naive.headwaySeconds, 900);
        assert.ok(naive.headwaySeconds === 300 || naive.headwaySeconds === 1500);
    });

    test('on the trunk the two branches really do add up to every 15 minutes', () => {
        const trunk = at('Y:0', 'A', 7000);
        assert.equal(trunk.headwaySeconds, 900);
        near(trunk.expectedSpacingMetres, 4500, 1);
        assert.equal(trunk.tripsConsidered, 6);
    });

    test('on one branch it is that branch alone: every 30 minutes', () => {
        assert.equal(at('Y:0', 'A', 2000).headwaySeconds, 1800);
        assert.equal(at('Y:0', 'B', 3000).headwaySeconds, 1800);
    });

    test('a short-turn doubles the service on the half it covers and not beyond', () => {
        assert.equal(at('W:0', 'L', 2000).headwaySeconds, 900);
        assert.equal(at('W:0', 'L', 8000).headwaySeconds, 1800);
    });

    test('somewhere the route does not go has no schedule', () => {
        const [lat, lon] = pointAt(shapes.get('L'), 2000);
        assert.equal(timetable.scheduledAt('Y:0', CLOCK, lat, lon), null);
    });

    test('a timing curve moves when a trip reaches a place, not just a straight-line guess', () => {
        // Path B spends 80% of its running time on its branch, which is 62% of its length.
        const steps = 20;
        const curve = [];
        for (let i = 0; i <= steps; i++) {
            const distance = 13000 * i / steps;
            const share = distance <= 8000 ? 0.8 * distance / 8000 : 0.8 + 0.2 * (distance - 8000) / 5000;
            curve.push(Math.round(share * 1000));
        }
        const slow = network({ steps, scale: 1000, curves: { B: curve } });
        near(slow.timetable.timeShareAt(slow.shapes.get('B'), 8000), 0.8, 0.02, 'share of time at the junction');
        near(slow.timetable.timeShareAt(slow.shapes.get('A'), 5000), 0.5, 1e-9, 'a path with no curve is constant speed');

    });

    test('two paths that mesh unevenly still read as how often a bus really comes', () => {
        // Path B crawls along its branch and reaches the junction 8 minutes later than before, so
        // on the trunk the buses now pass alternately 23 and 7 minutes apart. Calling that "every
        // 7 minutes" would make the scheduled 23-minute wait look like a severe gap, and "every
        // 23" would make the scheduled 7 look like bunching. It is a bus every 15 minutes.
        const steps = 20;
        const curve = [];
        for (let i = 0; i <= steps; i++) {
            const distance = 13000 * i / steps;
            const share = distance <= 8000 ? 0.8 * distance / 8000 : 0.8 + 0.2 * (distance - 8000) / 5000;
            curve.push(Math.round(share * 1000));
        }
        const slow = network({ steps, scale: 1000, curves: { B: curve } });
        const [lat, lon] = pointAt(slow.shapes.get('A'), 7000);
        const trunk = slow.timetable.scheduledAt('Y:0', CLOCK, lat, lon);
        near(trunk.headwaySeconds, 900, 1);
        assert.equal(trunk.tripsConsidered, 6);
    });
});

describe('engine on several paths', () => {
    function setup() {
        const { timetable, shapes, firstTrip } = network();
        const engine = new HeadwayEngine(timetable);
        /** A bus `metres` along the named path. */
        const bus = (id, path, metres, seconds = T0 - 5) => {
            const [lat, lon] = pointAt(shapes.get(path), metres);
            return { id, tripId: String(firstTrip[path] + 2), routeId: 'unused', lat, lon, seconds };
        };
        const ingest = vehicles => engine.ingest(decodeVehiclePositions(encodeFeed(T0, vehicles)));
        return { bus, ingest };
    }

    test('one bus on the trunk and one still on the other branch, correctly spaced, are fine', () => {
        const { bus, ingest } = setup();
        // Bus 1 came up branch A and is 4 km up the trunk. Bus 2 is on branch B, 500 m short of
        // the junction - 4,500 m of road behind bus 1.
        const [route] = ingest([bus('1', 'A', 9000), bus('2', 'B', 7500)]).routes;

        assert.equal(route.severalPaths, true);
        assert.equal(route.vehicleCount, 2);
        assert.equal(route.scheduledHeadwaySeconds, 900);
        assert.equal(route.gapsMetres.length, 1);
        near(route.worstGapMetres, 4500, 5);
        near(route.headwayRatio, 1.0, 0.01);
        assert.equal(route.status, 'ON_SCHEDULE');
    });

    test('buses from different branches running together on the trunk are caught, once', () => {
        const { bus, ingest } = setup();
        // 2 km up the trunk, and 300 m behind it. Measured along their own paths these two are
        // 7,000 m and 9,700 m along: subtracting those would say they are 2.7 km apart.
        const snapshot = ingest([bus('1', 'A', 7000), bus('2', 'B', 9700)]);
        const [route] = snapshot.routes;

        assert.equal(route.gapsMetres.length, 1, 'one pair, not one from each bus');
        near(route.worstGapMetres, 300, 5);
        near(route.headwayRatio, 300 / 4500, 0.005);
        assert.equal(route.status, 'SEVERE_BUNCHING');
        assert.deepEqual(route.worstPairVehicles, ['2', '1'], 'follower, then leader');
        assert.equal(snapshot.alerts.length, 1);
    });

    test('two buses exactly level on different paths are one pair, not none', () => {
        const { bus, ingest } = setup();
        const [route] = ingest([bus('1', 'A', 7000), bus('2', 'B', 10000)]).routes;
        assert.equal(route.gapsMetres.length, 1);
        near(route.worstGapMetres, 0, 3);
        assert.equal(route.status, 'SEVERE_BUNCHING');
    });

    test('buses on two different branches are not compared at all', () => {
        const { bus, ingest } = setup();
        const snapshot = ingest([bus('1', 'A', 2000), bus('2', 'B', 2000)]);
        const [route] = snapshot.routes;

        assert.equal(route.vehicleCount, 2);
        assert.deepEqual(route.gapsMetres, []);
        assert.equal(route.status, null);
        assert.equal(route.scheduledHeadwaySeconds, 1800, 'still says how often the bus you can see is due');
        assert.equal(snapshot.alerts.length, 0);
    });

    test('the same 4.4 km is fine where a short-turn doubles the service and bunched where it does not', () => {
        const first = setup();
        const [shared] = first.ingest([first.bus('1', 'L', 4800), first.bus('2', 'S', 400)]).routes;
        assert.equal(shared.scheduledHeadwaySeconds, 900);
        near(shared.headwayRatio, 4400 / 4500, 0.01);
        assert.equal(shared.status, 'ON_SCHEDULE');

        const second = setup();
        const [beyond] = second.ingest([second.bus('1', 'L', 9600), second.bus('2', 'L', 5200)]).routes;
        assert.equal(beyond.scheduledHeadwaySeconds, 1800);
        near(beyond.headwayRatio, 4400 / 9000, 0.01);
        assert.equal(beyond.status, 'BUNCHING');
    });

    test('a bus ahead that has already left the short-turn\'s path still counts as the bus in front', () => {
        const { bus, ingest } = setup();
        // The short-turn bus is 2 km along. The full-length bus ahead of it is at 6.5 km, past
        // where the short-turn ends - but riders between them saw it go by 4.5 km ago.
        const [route] = ingest([bus('1', 'L', 6500), bus('2', 'S', 2000)]).routes;

        assert.equal(route.gapsMetres.length, 1);
        near(route.worstGapMetres, 4500, 5);
        assert.equal(route.scheduledHeadwaySeconds, 900, 'judged where both run, not where only one does');
        assert.equal(route.status, 'ON_SCHEDULE');
        assert.deepEqual(route.worstPairVehicles, ['2', '1']);
    });

    test('on a path that uses one street twice, the schedule is read at the pass the bus is on', () => {
        const { timetable, shapes } = network();
        const engine = new HeadwayEngine(timetable);
        const bus = { shape: shapes.get('P1'), distance: 2500 };

        near(engine.scheduledWhere('V:0', CLOCK, bus).headwaySeconds, 1200, 1, 'every 20 minutes');

        // Why it needs saying: the nearest point of P2 to this place is on its SECOND pass, ten
        // minutes of running time later. Read there, P2's buses are timed at the wrong moment.
        const [lat, lon] = pointAt(bus.shape, bus.distance);
        const p2 = shapes.get('P2');
        near(engine.sharedPaths.carry(bus.shape, p2, bus.distance, lat, lon), 2500, 10, 'the first pass');
        near(project(p2, lat, lon).distanceAlongRouteMetres, 5495, 10, 'the nearest point, on the second pass');
    });

    test('a route with one path is measured exactly as before', () => {
        const { bus, ingest } = setup();
        // Only full-length buses out, at an hour when the timetable still lists the short-turns.
        const [route] = ingest([bus('1', 'L', 9000), bus('2', 'L', 8700)]).routes;
        assert.equal(route.status, 'SEVERE_BUNCHING');
        assert.equal(route.scheduledHeadwaySeconds, 1800);
    });
});
