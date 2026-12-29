/*
 * The findings sheet: the few things in the record that someone could act on.
 *
 * The record page lists everything. This picks out four things and puts a route's number beside
 * some of them, which is a heavier thing to do than printing a ledger: a route named here is
 * being pointed at. So the bars are higher than on the record page.
 *
 *   - a direction is named for its bunching only when judged in MIN_TO_NAME readings (20 hours),
 *     not the two hours that get it ranked in the ledger;
 *   - a route is named for being missing from the feed only with MIN_TRIPS_TO_NAME scheduled
 *     trips in the record;
 *   - a comparison is only made when both sides have MIN_FOR_FINDING readings and, between parts
 *     of a weekday, when the record holds more than one weekday;
 *   - trips are divided into seen, cancelled and unexplained only with MIN_TRIPS_CHECKED of them;
 *   - a finding with too little behind it is null, and the page leaves it out.
 *
 * Everything covers the last 28 days recorded, the window history.json already adds up. Every
 * sentence is written by rule from the counts. None says why: the record cannot know.
 *
 * No DOM and no fetch, so it runs under `node --test`.
 */
import {
    summarise, outcomes, rankRoutes, whereBunched, hoursOf, PERIOD_NAMES,
    MIN_FOR_FINDING, MIN_DAYS_OF_A_KIND
} from './history.js';

/** A direction is named for its bunching only when judged in this many readings: 20 hours. */
export const MIN_TO_NAME = 600;

/** A route is named for how much of it appeared in the feed only with this many scheduled trips. */
export const MIN_TRIPS_TO_NAME = 100;

/**
 * What became of the trips is said only once this many could be checked against MARTA's list of
 * cancelled trips: about a day and a half of service, so that it is never one bad morning.
 */
export const MIN_TRIPS_CHECKED = 10_000;

/** The record's figures by route cover this many days at most. */
export const WINDOW_DAYS = 28;

/** Parts of the day in the order a day has them. */
export const PART_ORDER = ['am', 'midday', 'pm', 'evening', 'night'];

/** Two tenths of a route side by side hold 20% of the bunching if it is spread evenly. */
const A_FIFTH_THAT_STANDS_OUT = 0.24;

const pct = share => Math.round(share * 100) + '%';
const whole = number => Math.round(number).toLocaleString('en-US');
const numeric = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });

/** "14", "14 and 79", "14, 79 and 109". */
export function listed(names) {
    if (names.length < 2) return names.join('');
    return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

/**
 * The days the findings cover: the last 28 recorded.
 *
 * @returns {{days: number, from: string|null, to: string|null, weekdays: number,
 *            weekendDays: number, fullDays: object[]}}
 */
export function windowOf(history) {
    const days = (history.days || []).slice(-WINDOW_DAYS);
    let weekdays = 0;
    let weekendDays = 0;
    for (const day of days) {
        const dayOfWeek = new Date(day.date + 'T12:00:00Z').getUTCDay();
        if (dayOfWeek === 0 || dayOfWeek === 6) weekendDays++;
        else weekdays++;
    }
    return {
        days: days.length,
        from: days.length ? days[0].date : null,
        to: days.length ? days[days.length - 1].date : null,
        weekdays, weekendDays,
        fullDays: days.filter(day => day.hours === 24)
    };
}

/**
 * How much of the timetable showed up in MARTA's feed, route by route.
 *
 * Both directions of a route are added together: a route is in the feed or it is not. `routes`
 * holds every route with enough scheduled trips to be named, least reported first.
 *
 * `missingPerDay` is the average, over days recorded in full, of scheduled trips that never
 * appeared. Part days are left out of it, because a part day has fewer trips to miss.
 *
 * @returns {null | {share, trips, seen, routes, silent, heardShare, best, unlisted, perDay, claim, also}}
 */
export function coverage(history) {
    const byRoute = new Map();
    for (const route of history.routes || []) {
        const summary = summarise(route.last28 || []);
        const sum = byRoute.get(route.route) || byRoute.set(route.route, { route: route.route, trips: 0, seen: 0 }).get(route.route);
        sum.trips += summary.trips;
        sum.seen += summary.tripsSeen;
    }
    const all = [...byRoute.values()];
    const trips = all.reduce((total, route) => total + route.trips, 0);
    const seen = all.reduce((total, route) => total + route.seen, 0);
    if (trips < MIN_TRIPS_TO_NAME) return null;

    const routes = all.filter(route => route.trips >= MIN_TRIPS_TO_NAME)
        .map(route => ({ ...route, share: route.seen / route.trips }))
        .sort((a, b) => a.share - b.share || numeric(a.route, b.route));
    const silent = routes.filter(route => route.seen === 0);
    const heard = routes.filter(route => route.seen > 0);
    const heardTrips = heard.reduce((total, route) => total + route.trips, 0);
    const heardShare = heardTrips ? heard.reduce((total, route) => total + route.seen, 0) / heardTrips : null;

    const { fullDays } = windowOf(history);
    const counted = fullDays.filter(day => day.tripsDue > 0);
    const perDay = counted.length ? {
        days: counted.length,
        due: counted.reduce((total, day) => total + day.tripsDue, 0) / counted.length,
        missing: counted.reduce((total, day) => total + day.tripsDue - Math.min(day.tripsDue, day.tripsSeen || 0), 0) / counted.length
    } : null;

    const share = seen / trips;
    let also = null;
    if (silent.length && heard.length) {
        also = silent.length + ' of ' + routes.length + ' routes never appeared at all: '
            + listed(silent.map(route => route.route)) + '. On the routes that did appear, '
            + pct(heardShare) + ' of trips were seen.';
    }
    return {
        share, trips, seen, routes, silent, heardShare,
        best: heard.slice(-3).reverse(),
        unlisted: all.length - routes.length,
        perDay,
        claim: pct(share) + ' of scheduled trips appeared in MARTA\'s live feed.',
        also
    };
}

/**
 * Of the trips that never appeared, how many MARTA had cancelled.
 *
 * MARTA lists the trips it cancels in a second feed, which the record has kept since late December
 * 2026, a month after it began. So this covers fewer days than the rest of the sheet: `from`,
 * `to` and `days` say which. Null until enough trips have been checked.
 *
 * @returns {null | {checked, seen, cancelled, unexplained, cancelledSeen, shares, ofMissing, days,
 *                   from, to, claim, also}}
 */
export function cancellations(history) {
    const sum = { checked: 0, seen: 0, cancelled: 0, unexplained: 0, cancelledSeen: 0 };
    for (const route of history.routes || []) {
        const found = outcomes(route.last28 || []);
        for (const name of Object.keys(sum)) sum[name] += found[name];
    }
    if (sum.checked < MIN_TRIPS_CHECKED) return null;

    const days = (history.days || []).slice(-WINDOW_DAYS).filter(day => day.checked > 0);
    const missing = sum.cancelled + sum.unexplained;
    const shares = {
        seen: sum.seen / sum.checked, cancelled: sum.cancelled / sum.checked, unexplained: sum.unexplained / sum.checked
    };
    const ofMissing = missing ? sum.cancelled / missing : null;
    return {
        ...sum, shares, ofMissing,
        days: days.length,
        from: days.length ? days[0].date : null,
        to: days.length ? days[days.length - 1].date : null,
        claim: 'MARTA cancelled ' + pct(shares.cancelled) + ' of scheduled trips and no bus appeared. Another '
            + pct(shares.unexplained) + ' were not on its cancelled list, but no bus appeared for them either.',
        also: ofMissing === null ? null
            : 'Cancellations account for ' + pct(ofMissing) + ' of the trips missing from the live feed.'
    };
}

/**
 * The parts of a weekday, in day order, with the most and least bunched picked out.
 *
 * Null with fewer than two weekdays in the record, with fewer than two parts that have enough
 * readings, or when the most and least bunched parts are within two points of each other: that
 * is a day without a pattern, and saying "worst in the afternoon" of it would be noise.
 */
export function weekdayParts(history) {
    const when = (history.network && history.network.when) || {};
    const { weekdays } = windowOf(history);
    if (weekdays < MIN_DAYS_OF_A_KIND) return null;

    const parts = PART_ORDER
        .map(period => ({ period, summary: summarise((when[period] && when[period].weekday) || []) }))
        .filter(part => part.summary.measured >= MIN_FOR_FINDING);
    if (parts.length < 2) return null;

    const byBunching = [...parts].sort((a, b) => b.summary.shares.close - a.summary.shares.close);
    const worst = byBunching[0];
    const best = byBunching[byBunching.length - 1];
    if (worst.summary.shares.close - best.summary.shares.close < 0.02) return null;

    return {
        parts, worst, best, weekdays,
        claim: 'On weekdays, buses were bunched ' + pct(worst.summary.shares.close) + ' of the time in '
            + PERIOD_NAMES[worst.period] + ', against ' + pct(best.summary.shares.close) + ' in '
            + PERIOD_NAMES[best.period] + '.'
    };
}

/** Frequent routes against the rest. Null unless both have enough readings. */
export function tiers(history) {
    const both = history.network && history.network.tiers;
    if (!both) return null;
    const frequent = summarise(both.frequent || []);
    const other = summarise(both.other || []);
    if (frequent.measured < MIN_FOR_FINDING || other.measured < MIN_FOR_FINDING) return null;
    const minutes = history.frequentMinutes || 15;
    return {
        frequent, other, minutes,
        claim: 'Routes scheduled every ' + minutes + ' minutes or better were evenly spaced ' + pct(frequent.shares.even)
            + ' of the time, against ' + pct(other.shares.even) + ' on the rest.'
    };
}

/**
 * The directions bunched the largest share of the time, among those judged long enough to name.
 *
 * `concentration` is the share of every bunched reading in the record that the listed directions
 * account for, and `ofDirections` how many directions had a bus judged at all.
 *
 * @param {object} history
 * @param {number} [limit] how many to list
 */
export function worstDirections(history, limit = 8) {
    const ranked = rankRoutes(history.routes || [], { sort: 'bunched' })
        .filter(row => row.summary.measured >= MIN_TO_NAME);
    if (!ranked.length) return null;

    const closeOf = summary => summary.shares ? summary.shares.close * summary.measured : 0;
    const everyone = (history.routes || []).map(route => summarise(route.last28 || []));
    const allClose = everyone.reduce((total, summary) => total + closeOf(summary), 0);
    const rows = ranked.slice(0, limit).map(row => ({
        route: row.route,
        summary: row.summary,
        hours: hoursOf(row.summary.measured, history.minutesPerCopy),
        where: whereBunched(row.route.where28)
    }));
    const listedClose = rows.reduce((total, row) => total + closeOf(row.summary), 0);
    const top = rows[0];

    return {
        rows,
        eligible: ranked.length,
        ofDirections: everyone.filter(summary => summary.measured > 0).length,
        concentration: allClose > 0 ? listedClose / allClose : null,
        claim: 'The most bunched direction was route ' + top.route.route
            + (top.route.headsign ? ' toward ' + top.route.headsign : '') + ': bunched '
            + pct(top.summary.shares.close) + ' of the ' + whole(top.hours) + ' hours it was judged.'
    };
}

/**
 * Where along a route the bunching was, over every route together.
 *
 * `fifth` is the two neighbouring tenths holding the most. It is only called a place where
 * bunching gathers when it holds noticeably more than the fifth an even spread would give it;
 * otherwise the sentence says the bunching was spread along the route, which is also a finding.
 */
export function whereOverall(history) {
    const sums = new Array(10).fill(0);
    for (const route of history.routes || []) {
        (route.where28 || []).forEach((count, index) => { if (index < 10) sums[index] += count || 0; });
    }
    const where = whereBunched(sums);
    if (!where || where.total < MIN_FOR_FINDING) return null;

    let start = 0;
    for (let i = 1; i < 9; i++) {
        if (where.shares[i] + where.shares[i + 1] > where.shares[start] + where.shares[start + 1]) start = i;
    }
    const share = where.shares[start] + where.shares[start + 1];
    const gathers = share >= A_FIFTH_THAT_STANDS_OUT;
    return {
        ...where,
        fifth: { from: start * 10, to: start * 10 + 20, share },
        gathers,
        claim: gathers
            ? 'Taking every route together, ' + pct(share) + ' of the bunching was ' + (start * 10) + ' to '
                + (start * 10 + 20) + '% of the way along the route, where an even spread would put 20%.'
            : 'Taking every route together, the bunching was spread along the route and not gathered in one stretch of it.'
    };
}

/**
 * Everything the findings sheet draws.
 *
 * `thin` says the record is shorter than the 28 days the figures are meant to cover, so the page
 * can say so in the red pencil. Any finding may be null.
 */
export function brief(history) {
    const window = windowOf(history);
    return {
        window,
        thin: window.days < WINDOW_DAYS,
        coverage: window.days ? coverage(history) : null,
        cancellations: window.days ? cancellations(history) : null,
        parts: window.days ? weekdayParts(history) : null,
        tiers: window.days ? tiers(history) : null,
        directions: window.days ? worstDirections(history) : null,
        where: window.days ? whereOverall(history) : null
    };
}
