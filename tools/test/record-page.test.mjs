/*
 * The arithmetic behind the record page.
 *
 * Counts are in the order history.json uses:
 *   seen, measured, together, bunched, even, spread, longGap, scheduled, matched, tripsDue, tripsSeen
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
    summarise, countsFor, rankRoutes, dayShares, totals, hoursOf, whereBunched, findings,
    MIN_MEASURED, MIN_TRIPS
} from '../../site/core/history.js';

const NOTHING = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

const route = (group, last28, extra = {}) => ({
    group, route: group.split(':')[0], direction: Number(group.split(':')[1]), headsign: 'Somewhere',
    last7: NOTHING, last28, periods28: {}, where28: [], frequent: false, ...extra
});

describe('shares', () => {
    test('are of the readings that could be judged, not of every reading', () => {
        // Seen 400 times, judged 200 of them: 20 together, 30 bunched, 120 even, 20 spread, 10 long gap.
        const { shares, judged } = summarise([400, 200, 20, 30, 120, 20, 10, 0, 0]);
        assert.equal(judged, true);
        assert.equal(shares.even, 0.6);
        assert.equal(shares.close, 0.25, 'together and bunched');
        assert.equal(shares.far, 0.15, 'spread and long gap');
        assert.equal(shares.together + shares.bunched + shares.even + shares.spread + shares.longGap, 1);
    });

    test('a direction never judged has no shares at all, which is not the same as 0%', () => {
        const { shares, judged } = summarise([500, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert.equal(shares, null);
        assert.equal(judged, false);
    });

    test('two hours of judged readings is the least that is ranked', () => {
        assert.equal(MIN_MEASURED, 60);
        assert.equal(hoursOf(MIN_MEASURED), 2);
        assert.equal(summarise([90, 59, 0, 0, 59, 0, 0, 0, 0]).judged, false);
        assert.equal(summarise([90, 60, 0, 0, 60, 0, 0, 0, 0]).judged, true);
    });

    test('reporting is the share of scheduled trips that a bus ever reported', () => {
        // 40 trips scheduled, 10 of them seen. The moment-by-moment counts beside them are not used.
        assert.equal(summarise([0, 0, 0, 0, 0, 0, 0, 400, 396, 40, 10]).reporting, 0.25);
        assert.equal(summarise([10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).reporting, null, 'no trips is not 0%');
        assert.equal(summarise([0, 0, 0, 0, 0, 0, 0, 0, 0, 40, 41]).reporting, 1, 'a share cannot pass 100%');
        assert.equal(summarise([0, 0, 0, 0, 0, 0, 0, 400, 100]).reporting, null,
            'a record from before trips were counted one by one has no such figure');
    });

    test('an older record with seven counts still reads', () => {
        const summary = summarise([400, 200, 20, 30, 120, 20, 10]);
        assert.equal(summary.shares.even, 0.6);
        assert.equal(summary.reporting, null);
    });
});

describe('ranking', () => {
    const routes = [
        route('15:0', [900, 800, 40, 120, 560, 60, 20, 3000, 2700, 100, 90]),      // 20% bunched, 10% gapped, 90 of 100 trips seen
        route('39:1', [900, 400, 60, 100, 200, 30, 10, 3000, 1200, 100, 40], { frequent: true }),   // 40% bunched, 40% seen
        route('5:0', [900, 600, 0, 30, 390, 120, 60, 3000, 2100, 100, 70]),        // 5% bunched, 30% gapped, 70% seen
        route('800:0', [300, 10, 5, 5, 0, 0, 0, 40, 10, 8, 2]),                    // 100% bunched, on ten readings; 8 trips
        route('71:1', [0, 0, 0, 0, 0, 0, 0, 2000, 0, 60, 0]),                      // 60 trips scheduled, none ever seen
        route('2:1', NOTHING)                                               // nothing at all
    ];
    const order = options => rankRoutes(routes, options).map(row => row.route.group);

    test('most bunched first, with the barely-judged directions kept out of the ranking', () => {
        assert.deepEqual(order({ sort: 'bunched' }), ['39:1', '15:0', '5:0', '71:1', '800:0']);
        assert.deepEqual(rankRoutes(routes, { sort: 'bunched' }).map(row => row.ranked), [true, true, true, false, false]);
    });

    test('most gapped, most even and plain route order', () => {
        assert.deepEqual(order({ sort: 'gapped' }).slice(0, 3), ['5:0', '15:0', '39:1']);
        assert.deepEqual(order({ sort: 'even' }).slice(0, 3), ['15:0', '5:0', '39:1']);
        assert.deepEqual(order({ sort: 'route' }), ['5:0', '15:0', '39:1', '71:1', '800:0'], '5 before 15, not "15" before "5"');
    });

    test('least reported puts the direction nobody saw at the top, where it belongs', () => {
        assert.deepEqual(order({ sort: 'reported' }), ['71:1', '39:1', '5:0', '15:0', '800:0']);
        const rows = rankRoutes(routes, { sort: 'reported' });
        assert.equal(rows[0].summary.reporting, 0);
        assert.equal(rows[4].ranked, false, '8 scheduled trips is under the ' + MIN_TRIPS + ' needed');
    });

    test('frequent only', () => {
        assert.deepEqual(order({ tier: 'frequent' }), ['39:1']);
    });

    test('a tie goes to the direction with more evidence', () => {
        const tied = [route('1:0', [200, 100, 0, 20, 80, 0, 0, 0, 0]), route('2:0', [900, 500, 0, 100, 400, 0, 0, 0, 0])];
        assert.deepEqual(rankRoutes(tied, { sort: 'bunched' }).map(row => row.route.group), ['2:0', '1:0']);
    });

    test('a direction with no bus seen and no trip scheduled is not listed', () => {
        assert.ok(!order({}).includes('2:1'));
    });

    test('a part of the day is answered from 28 days whatever window is asked for', () => {
        const peak = route('15:0', [900, 800, 40, 120, 560, 60, 20, 0, 0], {
            last7: [200, 180, 0, 0, 180, 0, 0, 0, 0],
            periods28: { pm: [300, 280, 30, 90, 140, 15, 5, 0, 0] }
        });
        assert.deepEqual(countsFor(peak, 'last7', 'all'), [200, 180, 0, 0, 180, 0, 0, 0, 0]);
        assert.deepEqual(countsFor(peak, 'last7', 'pm'), [300, 280, 30, 90, 140, 15, 5, 0, 0]);
        assert.deepEqual(countsFor(peak, 'last28', 'night'), NOTHING);
    });
});

describe('days', () => {
    const monday = { date: '2026-11-30', hours: 24, copies: 720, measured: 2000, even: 1500, tripsDue: 5000, tripsSeen: 2750 };
    const sunday = { date: '2026-11-29', hours: 12, copies: 360, measured: 500, even: 250, tripsDue: 2000, tripsSeen: 800 };

    test('a day is two shares, each of its own denominator', () => {
        assert.deepEqual(dayShares(monday), { even: 0.75, reporting: 0.55 });
        assert.deepEqual(dayShares({ measured: 0, even: 0, tripsDue: 0, tripsSeen: 0 }), { even: null, reporting: null });
        assert.deepEqual(dayShares({ measured: 10, even: 5, scheduled: 400, matched: 100 }), { even: 0.5, reporting: null });
    });

    test('several days are weighted by how much each recorded, not averaged as percentages', () => {
        const all = totals([monday, sunday]);
        assert.equal(all.hours, 36);
        assert.equal(all.copies, 1080);
        assert.equal(all.even, 1750 / 2500, '70%, not the 62.5% a plain average of 75% and 50% gives');
        assert.equal(all.reporting, 3550 / 7000);
    });
});

describe('where the bunching was', () => {
    test('needs thirty bunched readings before it says anything', () => {
        assert.equal(whereBunched([5, 5, 5, 5, 5, 0, 0, 0, 0, 4]), null);
        assert.equal(whereBunched(undefined), null);
    });

    test('names the tenth of the route with the most', () => {
        const where = whereBunched([0, 0, 5, 10, 40, 30, 10, 5, 0, 0]);
        assert.equal(where.total, 100);
        assert.equal(where.peak, 4);
        assert.equal(where.shares[4], 0.4);
    });
});

describe('findings', () => {
    // Enough of everything: frequent routes bunch more, the afternoon peak is the worst part of
    // a weekday, weekends are more even, and one route in three never appears in the feed.
    const counts = (measured, closeShare, farShare, trips = 0, seenShare = 0) => {
        const close = Math.round(measured * closeShare);
        const far = Math.round(measured * farShare);
        return [measured * 2, measured, Math.round(close / 2), close - Math.round(close / 2), measured - close - far,
            far, 0, 0, 0, trips, Math.round(trips * seenShare)];
    };
    const history = {
        v: 1, minutesPerCopy: 2, frequentMinutes: 15,
        // Two weeks of record: ten weekdays, two Saturdays and two Sundays.
        days: Array.from({ length: 14 }, (_, i) => ({
            date: new Date(Date.UTC(2026, 10, 16 + i)).toISOString().slice(0, 10),
            hours: 24, copies: 720, measured: 3000, even: 2100, tripsDue: 990, tripsSeen: 600
        })),
        weeks: ['2026-11-16', '2026-11-23'],
        weekDays: [7, 7],
        routes: [
            route('15:0', counts(2000, 0.30, 0.10, 600, 0.8), { frequent: true, headsign: 'Lindbergh', where28: [0, 0, 0, 0, 0, 0, 100, 400, 100, 0] }),
            route('5:0', counts(1000, 0.10, 0.10, 300, 0.4)),
            route('79:0', counts(0, 0, 0, 50, 0)),          // scheduled all day, never once in the feed
            route('79:1', counts(0, 0, 0, 40, 0))
        ],
        network: {
            tiers: { frequent: counts(2000, 0.30, 0.10), other: counts(1000, 0.10, 0.10) },
            when: {
                am: { weekday: counts(600, 0.20, 0.1), saturday: counts(200, 0.1, 0.1), sunday: counts(200, 0.1, 0.1) },
                pm: { weekday: counts(600, 0.40, 0.1), saturday: counts(200, 0.1, 0.1), sunday: counts(200, 0.1, 0.1) },
                night: { weekday: counts(100, 0.90, 0), saturday: NOTHING, sunday: NOTHING }
            },
            weeks: [counts(1500, 0.20, 0.1), counts(1500, 0.26, 0.1)]
        }
    };
    const said = id => (findings(history).find(item => item.id === id) || {}).text;

    test('states the network, the tiers and the time of day in plain sentences with their numbers', () => {
        assert.match(said('overall'), /evenly spaced 67% of the time, bunched 23% and gapped 10%/);
        assert.match(said('frequent'), /every 15 minutes or better, buses were bunched 30% .* against 10% on the rest/);
        assert.match(said('when'), /most common in the afternoon peak \(3 to 7 PM\), at 40% .* least in the morning peak \(6 to 9 AM\), at 20%/);
        assert.match(said('weekend'), /on weekdays and 80% at weekends/);
        assert.match(said('reporting'),
            /61% of scheduled trips appeared in MARTA's feed at any point\. 1 of 3 routes never appeared at all; on the routes that did, 67% of trips appeared/);
        assert.match(said('worst'), /route 15 toward Lindbergh: bunched 30% of the 67 hours it was judged, most often about 75% of the way along/);
        assert.match(said('trend'), /latest week buses were bunched 26% .* the week before, 20%/);
    });

    test('a part of the day with too few readings cannot be "the worst", however bad it looks', () => {
        // Night was bunched 90% of the time - on 100 readings. It is not mentioned.
        assert.doesNotMatch(said('when'), /small hours/);
    });

    test('one Monday is not "weekdays", and two days are not two weeks', () => {
        // The same readings, but all the record holds is a Sunday evening and a Monday.
        const twoDays = { ...history, days: [{ date: '2026-11-29' }, { date: '2026-11-30' }], weekDays: [1, 1] };
        const ids = findings(twoDays).map(item => item.id);
        assert.deepEqual(ids, ['overall', 'frequent', 'reporting', 'worst'],
            'nothing is said about parts of a weekday, weekends or the trend');
    });

    test('says nothing when the record is empty, and less when it is thin', () => {
        assert.deepEqual(findings({ days: [], routes: [], network: {} }), []);
        const thin = { ...history, routes: [route('5:0', counts(100, 0.1, 0.1, 400, 0.5))],
            network: { tiers: { frequent: NOTHING, other: counts(100, 0.1, 0.1) }, when: {}, weeks: [] } };
        assert.deepEqual(findings(thin).map(item => item.id), ['reporting']);
        assert.equal(findings(thin)[0].text, '50% of scheduled trips appeared in MARTA\'s feed at any point.',
            'with no route missing altogether, the second sentence is not written');
    });
});
