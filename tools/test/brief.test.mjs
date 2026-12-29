/*
 * What the findings sheet says, and how much it needs before it says it.
 *
 * Counts are in the order history.json uses:
 *   seen, measured, together, bunched, even, spread, longGap, scheduled, matched, tripsDue, tripsSeen
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
    brief, coverage, cancellations, weekdayParts, tiers, worstDirections, whereOverall, windowOf, listed,
    MIN_TO_NAME, MIN_TRIPS_TO_NAME, MIN_TRIPS_CHECKED
} from '../../site/core/brief.js';

const NOTHING = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** Judged `measured` times; `closeShare` of them bunched, `farShare` gapped; trips and how many were seen. */
const counts = (measured, closeShare, farShare, trips = 0, seenShare = 0) => {
    const close = Math.round(measured * closeShare);
    const far = Math.round(measured * farShare);
    return [measured * 2, measured, Math.round(close / 2), close - Math.round(close / 2), measured - close - far,
        far, 0, 0, 0, trips, Math.round(trips * seenShare)];
};

const route = (group, last28, extra = {}) => ({
    group, route: group.split(':')[0], direction: Number(group.split(':')[1]), headsign: 'Somewhere',
    last7: NOTHING, last28, periods28: {}, where28: [], frequent: false, ...extra
});

/** `length` days in a row from Monday 16 November 2026. */
const days = (length, day = {}) => Array.from({ length }, (_, i) => ({
    date: new Date(Date.UTC(2026, 10, 16 + i)).toISOString().slice(0, 10),
    hours: 24, copies: 720, measured: 3000, even: 2100, tripsDue: 1000, tripsSeen: 600, ...day
}));

const history = {
    v: 1, minutesPerCopy: 2, frequentMinutes: 15,
    days: days(14),
    routes: [
        route('15:0', counts(2000, 0.30, 0.10, 600, 0.8), { frequent: true, headsign: 'Lindbergh', where28: [0, 0, 0, 0, 0, 0, 100, 400, 100, 0] }),
        route('15:1', counts(1500, 0.20, 0.10, 600, 0.6), { frequent: true, headsign: 'Perimeter', where28: [30, 30, 30, 30, 30, 30, 30, 30, 30, 30] }),
        route('5:0', counts(1000, 0.10, 0.10, 300, 0.4), { where28: [10, 10, 10, 10, 10, 10, 10, 10, 10, 10] }),
        route('800:0', counts(100, 0.90, 0, 40, 0.5)),       // bunched nine tenths of the time, on 100 readings
        route('79:0', counts(0, 0, 0, 60, 0)),               // scheduled all day, never once in the feed
        route('79:1', counts(0, 0, 0, 50, 0)),
        route('14:0', counts(0, 0, 0, 120, 0))
    ],
    network: {
        tiers: { frequent: counts(3500, 0.26, 0.10), other: counts(1100, 0.17, 0.10) },
        when: {
            am: { weekday: counts(600, 0.20, 0.1), saturday: NOTHING, sunday: NOTHING },
            midday: { weekday: counts(600, 0.25, 0.1), saturday: NOTHING, sunday: NOTHING },
            pm: { weekday: counts(600, 0.40, 0.1), saturday: NOTHING, sunday: NOTHING },
            night: { weekday: counts(100, 0.90, 0), saturday: NOTHING, sunday: NOTHING }
        }
    }
};

describe('the days the findings cover', () => {
    test('are the last 28 recorded, counted by kind', () => {
        const window = windowOf({ days: days(40) });
        assert.equal(window.days, 28);
        assert.equal(window.from, '2026-11-28');
        assert.equal(window.to, '2026-12-25');
        assert.equal(window.weekdays + window.weekendDays, 28);
        assert.equal(window.weekendDays, 8);
    });

    test('a record shorter than 28 days is called thin', () => {
        assert.equal(brief(history).thin, true);
        assert.equal(brief({ ...history, days: days(28) }).thin, false);
    });

    test('an empty record has no findings, only a window with nothing in it', () => {
        const empty = brief({ days: [], routes: [], network: {} });
        assert.deepEqual([empty.coverage, empty.parts, empty.tiers, empty.directions, empty.where], [null, null, null, null, null]);
        assert.equal(empty.window.days, 0);
        assert.equal(empty.window.from, null);
    });
});

describe('how much of the timetable was in the feed', () => {
    const found = coverage(history);

    test('counts every scheduled trip, both directions of a route together', () => {
        // 600 + 600 + 300 + 40 + 60 + 50 + 120 trips; 480 + 360 + 120 + 20 seen.
        assert.equal(found.trips, 1770);
        assert.equal(found.seen, 980);
        assert.equal(found.claim, '55% of scheduled trips appeared in MARTA\'s live feed.');
        assert.deepEqual(found.routes.find(r => r.route === '15'), { route: '15', trips: 1200, seen: 840, share: 0.7 });
    });

    test('names the routes that never appeared, in route order, and says how the rest did', () => {
        assert.deepEqual(found.silent.map(r => r.route), ['14', '79']);
        assert.equal(found.also, '2 of 4 routes never appeared at all: 14 and 79. On the routes that did appear, 64% of trips were seen.');
    });

    test('a route with too few scheduled trips is not named either way', () => {
        assert.ok(MIN_TRIPS_TO_NAME > 40);
        assert.ok(!found.routes.some(r => r.route === '800'), '40 trips is too few to say anything about route 800');
        assert.equal(found.unlisted, 1);
        // Route 79 has 60 and 50: neither direction alone would do, the route as a whole does.
        assert.ok(found.routes.some(r => r.route === '79'));
    });

    test('lists routes least reported first and picks out the best three', () => {
        assert.deepEqual(found.routes.map(r => r.route), ['14', '79', '5', '15']);
        assert.deepEqual(found.best.map(r => r.route), ['15', '5']);
    });

    test('trips missing per day come from whole days only', () => {
        const mixed = { ...history, days: [...days(2), { date: '2026-11-18', hours: 6, copies: 180, tripsDue: 100, tripsSeen: 90 }] };
        const perDay = coverage(mixed).perDay;
        assert.equal(perDay.days, 2, 'the six-hour day is left out');
        assert.equal(perDay.due, 1000);
        assert.equal(perDay.missing, 400);
        assert.equal(coverage({ ...history, days: [{ date: '2026-11-18', hours: 6, tripsDue: 100, tripsSeen: 90 }] }).perDay, null);
    });

    test('says nothing about missing routes when none is missing, and nothing at all with no trips', () => {
        const allThere = { ...history, routes: history.routes.filter(r => !['79', '14'].includes(r.route)) };
        assert.equal(coverage(allThere).also, null);
        assert.equal(coverage({ ...history, routes: [route('5:0', counts(1000, 0.1, 0.1))] }), null);
    });
});

describe('trips cancelled', () => {
    /** `checked` trips, of which so many seen, cancelled, and cancelled but seen. */
    const fate = (...counts) => [...NOTHING, ...counts];
    const kept = { ...history,
        days: [...days(3), ...days(5).slice(3).map(day => ({ ...day, checked: 6000 }))],
        routes: [route('15:0', fate(8000, 5000, 400, 20)), route('5:0', fate(4000, 1000, 200, 0)), route('14:0', NOTHING)] };

    test('are told apart from trips nobody can account for', () => {
        const found = cancellations(kept);
        assert.deepEqual([found.checked, found.seen, found.cancelled, found.unexplained, found.cancelledSeen], [12000, 6000, 600, 5400, 20]);
        assert.equal(found.claim, 'MARTA cancelled 5% of scheduled trips and no bus appeared. Another 45% were not on its cancelled list, but no bus appeared for them either.');
        assert.equal(found.also, 'Cancellations account for 10% of the trips missing from the live feed.');
    });

    test('are said to cover only the days the list was kept', () => {
        const found = cancellations(kept);
        assert.deepEqual([found.days, found.from, found.to], [2, '2026-11-19', '2026-11-20']);
    });

    test('are not mentioned until enough trips were checked, nor by a record from before the list', () => {
        assert.equal(cancellations(history), null);
        assert.equal(brief(history).cancellations, null);
        assert.equal(cancellations({ ...kept, routes: [route('15:0', fate(MIN_TRIPS_CHECKED - 1, 5000, 400, 0))] }), null);
        assert.ok(cancellations({ ...kept, routes: [route('15:0', fate(MIN_TRIPS_CHECKED, 5000, 400, 0))] }));
    });
});

describe('parts of a weekday', () => {
    test('are given in day order, with the most and least bunched picked out', () => {
        const found = weekdayParts(history);
        assert.deepEqual(found.parts.map(part => part.period), ['am', 'midday', 'pm']);
        assert.equal(found.claim, 'On weekdays, buses were bunched 40% of the time in the afternoon peak (3 to 7 PM), '
            + 'against 20% in the morning peak (6 to 9 AM).');
    });

    test('a part with too few readings is left out, however bad it looks', () => {
        // Night was bunched 90% of the time, on 100 readings.
        assert.ok(!weekdayParts(history).parts.some(part => part.period === 'night'));
    });

    test('one weekday is not "weekdays"', () => {
        assert.equal(weekdayParts({ ...history, days: [{ date: '2026-11-29', hours: 24 }, { date: '2026-11-30', hours: 24 }] }), null);
    });

    test('a day with no pattern is not given one', () => {
        const flat = { ...history, network: { ...history.network, when: {
            am: { weekday: counts(600, 0.20, 0.1) }, pm: { weekday: counts(600, 0.21, 0.1) } } } };
        assert.equal(weekdayParts(flat), null);
    });
});

describe('frequent routes against the rest', () => {
    test('compares how evenly each was spaced', () => {
        const found = tiers(history);
        assert.equal(found.claim, 'Routes scheduled every 15 minutes or better were evenly spaced 64% of the time, against 73% on the rest.');
        assert.equal(found.frequent.shares.close, 0.26);
    });

    test('needs enough readings on both sides', () => {
        assert.equal(tiers({ ...history, network: { tiers: { frequent: counts(200, 0.5, 0), other: counts(5000, 0.1, 0.1) } } }), null);
        assert.equal(tiers({ ...history, network: {} }), null);
    });
});

describe('the most bunched directions', () => {
    const found = worstDirections(history);

    test('are named only after twenty hours of being judged', () => {
        assert.equal(MIN_TO_NAME, 600);
        assert.deepEqual(found.rows.map(row => row.route.group), ['15:0', '15:1', '5:0'],
            'route 800 was bunched 90% of the time on 100 readings and is not named');
        assert.equal(found.eligible, 3);
        assert.equal(found.ofDirections, 4);
    });

    test('the first is put in a sentence with its hours', () => {
        assert.equal(found.claim, 'The most bunched direction was route 15 toward Lindbergh: bunched 30% of the 67 hours it was judged.');
        assert.equal(found.rows[0].where.peak, 7);
    });

    test('the listed directions are a share of all the bunching in the record', () => {
        // 600 + 300 + 100 bunched readings listed, 90 more on route 800.
        assert.equal(found.concentration, 1000 / 1090);
        const two = worstDirections(history, 2);
        assert.equal(two.rows.length, 2);
        assert.equal(two.concentration, 900 / 1090);
    });

    test('with nobody judged long enough there is no list', () => {
        assert.equal(worstDirections({ ...history, routes: [route('800:0', counts(100, 0.9, 0))] }), null);
    });
});

describe('where along the route, over every route', () => {
    test('names the fifth of the route holding the most, when it stands out', () => {
        const found = whereOverall(history);
        // By tenth: 40, 40, 40, 40, 40, 40, 140, 440, 140, 40. Two pairs tie at 580; the earlier is named.
        assert.equal(found.total, 1000);
        assert.equal(found.fifth.from, 60);
        assert.equal(found.fifth.to, 80);
        assert.ok(Math.abs(found.fifth.share - 0.58) < 1e-9);
        assert.equal(found.gathers, true);
        assert.equal(found.claim, 'Taking every route together, 58% of the bunching was 60 to 80% of the way along the route, '
            + 'where an even spread would put 20%.');
    });

    test('says the bunching was spread out when no stretch stands out', () => {
        const even = { ...history, routes: [route('5:0', counts(1000, 0.3, 0.1), { where28: [30, 31, 30, 29, 30, 30, 32, 30, 29, 29] })] };
        const found = whereOverall(even);
        assert.equal(found.gathers, false);
        assert.match(found.claim, /spread along the route and not gathered in one stretch/);
    });

    test('needs enough bunched readings to say anything', () => {
        assert.equal(whereOverall({ ...history, routes: [route('5:0', counts(1000, 0.1, 0.1), { where28: [5, 5, 5, 5, 5, 5, 5, 5, 5, 5] })] }), null);
    });
});

describe('lists in words', () => {
    test('one, two and several', () => {
        assert.equal(listed(['14']), '14');
        assert.equal(listed(['14', '79']), '14 and 79');
        assert.equal(listed(['14', '79', '109']), '14, 79 and 109');
    });
});
