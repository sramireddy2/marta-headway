/*
 * Reading the record: shares, rankings, totals and findings from data/history.json.
 *
 * The file holds counts of two-minute readings (see docs/API.md). Everything a person wants to
 * know from it is a share of some of those counts, and there are three ways to get that wrong
 * which this module exists to prevent:
 *
 *   - dividing by the wrong thing. A verdict share is always of the readings in which the
 *     direction could be JUDGED. A route with one bus out all evening was not "evenly spaced".
 *   - ranking on almost nothing. A direction judged for ten minutes in a week, bunched for six
 *     of them, is not the most bunched route in Atlanta. Below a minimum it is listed, said to
 *     be too little to go on, and kept out of the ranking.
 *   - saying more than the record supports. A "finding" is only written when both sides of the
 *     comparison have enough readings behind them.
 *
 * No DOM and no fetch, so it runs under `node --test`.
 */

/** Position of each count in the arrays history.json uses. */
const SEEN = 0, MEASURED = 1, TOGETHER = 2, BUNCHED = 3, EVEN = 4, SPREAD = 5, LONG_GAP = 6,
    SCHEDULED = 7, TRIPS_DUE = 9, TRIPS_SEEN = 10,
    CHECKED = 11, CHECKED_SEEN = 12, CANCELLED = 13, CANCELLED_SEEN = 14;

const NONE = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** A direction is ranked on its spacing only if judged in at least this many readings: two hours. */
export const MIN_MEASURED = 60;

/** ...and on how much of its service appeared in the feed only with this many scheduled trips. */
export const MIN_TRIPS = 20;

/** A comparison between two groups is only stated when each has this many judged readings. */
export const MIN_FOR_FINDING = 300;

/** ...and one between kinds of day, only when the record holds this many days of each kind. */
export const MIN_DAYS_OF_A_KIND = 2;

/** ...and one between two weeks, only when each has this many days in the record. */
export const MIN_DAYS_IN_A_WEEK = 4;

export const WINDOWS = ['last7', 'last28'];
export const PERIODS = ['all', 'am', 'midday', 'pm', 'evening', 'night'];
export const SORTS = ['bunched', 'gapped', 'even', 'reported', 'route'];

export const PERIOD_NAMES = {
    am: 'the morning peak (6 to 9 AM)', midday: 'the middle of the day (9 AM to 3 PM)',
    pm: 'the afternoon peak (3 to 7 PM)', evening: 'the evening (7 PM to midnight)', night: 'the small hours (midnight to 6 AM)'
};

/**
 * The counts for one route direction over a window and a part of the day.
 *
 * Parts of the day are only kept for the 28-day window, so asking for one always answers from
 * 28 days whatever window is given.
 */
export function countsFor(route, window = 'last28', period = 'all') {
    if (period !== 'all') return (route.periods28 && route.periods28[period]) || NONE;
    return route[window] || NONE;
}

/**
 * @param {number[]} counts seen, measured, together, bunched, even, spread, longGap, scheduled,
 *        matched, tripsDue, tripsSeen
 * @returns {{seen, measured, judged, trips, tripsSeen, reporting, shares}}
 *          shares are fractions of `measured` and null when nothing was measured;
 *          trips is how many scheduled trips the record covered, tripsSeen how many of them a bus
 *          reported at any point, and reporting is the one over the other - null with no trips
 */
export function summarise(counts) {
    const measured = counts[MEASURED] || 0;
    const trips = counts[TRIPS_DUE] || 0;
    const tripsSeen = Math.min(trips, counts[TRIPS_SEEN] || 0);
    const out = {
        seen: counts[SEEN] || 0, measured, judged: measured >= MIN_MEASURED, shares: null,
        trips, tripsSeen,
        reporting: trips > 0 ? tripsSeen / trips : null
    };
    if (measured > 0) {
        const of = n => n / measured;
        out.shares = {
            together: of(counts[TOGETHER]), bunched: of(counts[BUNCHED]), even: of(counts[EVEN]),
            spread: of(counts[SPREAD]), longGap: of(counts[LONG_GAP]),
            // The two a rider cares about: buses too close together, and buses too far apart.
            close: of(counts[TOGETHER] + counts[BUNCHED]),
            far: of(counts[SPREAD] + counts[LONG_GAP])
        };
    }
    return out;
}

/**
 * What became of the scheduled trips that MARTA's list of cancelled trips was kept for.
 *
 * Every one is exactly one of three things: `seen` (a bus reported it, whatever the list said),
 * `cancelled` (on the list, and no bus), or `unexplained` (not on the list, and no bus). A record
 * from before the list was kept has fewer counts, and gives nought for all of them.
 */
export function outcomes(counts) {
    const checked = counts[CHECKED] || 0;
    const seen = counts[CHECKED_SEEN] || 0;
    const cancelled = counts[CANCELLED] || 0;
    return {
        checked, seen, cancelled,
        unexplained: Math.max(0, checked - seen - cancelled),
        cancelledSeen: counts[CANCELLED_SEEN] || 0
    };
}

const byRouteNumber = (a, b) => a.route.group.localeCompare(b.route.group, 'en', { numeric: true });

/**
 * Every direction, in the order asked for.
 *
 * Each row says whether it is `ranked`. For the spacing orders that means judged for at least
 * MIN_MEASURED readings; for "reported", having at least MIN_TRIPS scheduled trips in the record.
 * Unranked rows always come last, in route order. In plain route order nothing is ranked and
 * nothing is moved. Directions with no bus seen and no trip scheduled in the window are left out.
 *
 * @param {object[]} routes history.routes
 * @param {{window?: string, period?: string, sort?: string, tier?: 'all'|'frequent'}} [options]
 * @returns {Array<{route: object, counts: number[], summary: object, ranked: boolean}>}
 */
export function rankRoutes(routes, { window = 'last28', period = 'all', sort = 'bunched', tier = 'all' } = {}) {
    const rows = [];
    for (const route of routes) {
        if (tier === 'frequent' && !route.frequent) continue;
        const counts = countsFor(route, window, period);
        if (!counts[SEEN] && !counts[SCHEDULED] && !counts[TRIPS_DUE]) continue;
        const summary = summarise(counts);
        const ranked = sort === 'route' ? true
            : sort === 'reported' ? summary.trips >= MIN_TRIPS
            : summary.judged;
        rows.push({ route, counts, summary, ranked });
    }
    const key = {
        bunched: row => row.summary.shares.close,
        gapped: row => row.summary.shares.far,
        even: row => row.summary.shares.even,
        reported: row => -row.summary.reporting         // least reported first
    }[sort];

    return rows.sort((a, b) => {
        if (a.ranked !== b.ranked) return a.ranked ? -1 : 1;
        if (!a.ranked || !key) return byRouteNumber(a, b);
        // More readings wins a tie, so the better-evidenced direction is listed first.
        return key(b) - key(a) || b.summary.measured - a.summary.measured || byRouteNumber(a, b);
    });
}

/**
 * One day of the network as two shares.
 *
 *   even       of the readings in which a direction was judged, how many were evenly spaced
 *   reporting  of the scheduled trips the record covered, how many a bus ever reported
 *
 * Either is null when its denominator is zero - a day with no judged readings has no "even
 * share", which is different from an even share of nought.
 */
export function dayShares(day) {
    return {
        even: day.measured > 0 ? day.even / day.measured : null,
        reporting: day.tripsDue > 0 ? Math.min(1, (day.tripsSeen || 0) / day.tripsDue) : null
    };
}

/** The same two shares over several days, weighted by how much each day recorded. */
export function totals(days) {
    const sum = { copies: 0, hours: 0, measured: 0, even: 0, tripsDue: 0, tripsSeen: 0 };
    for (const day of days) for (const name of Object.keys(sum)) sum[name] += day[name] || 0;
    return { ...sum, ...dayShares(sum) };
}

/** Readings as time: one reading is `minutesPerCopy` minutes. */
export function hoursOf(readings, minutesPerCopy = 2) {
    return readings * minutesPerCopy / 60;
}

/** Adds arrays of counts together. */
export function sumCounts(list) {
    const out = [...NONE];
    for (const counts of list) for (let i = 0; i < out.length; i++) out[i] += (counts && counts[i]) || 0;
    return out;
}

/**
 * Which stretch of the route the bunching was on, from the ten counts in `where28`.
 *
 * @returns {{shares: number[], total: number, peak: number}|null} null when there are too few
 *          bunched readings (under 30) for "where" to mean anything
 */
export function whereBunched(where) {
    const total = (where || []).reduce((a, b) => a + b, 0);
    if (total < 30) return null;
    const shares = where.map(n => n / total);
    return { shares, total, peak: shares.indexOf(Math.max(...shares)) };
}

const pct = share => Math.round(share * 100) + '%';

/**
 * What the record supports saying, as plain sentences.
 *
 * Each one is a comparison or a total with enough readings behind it; with too few it is left
 * out, so a thin record produces a short list and an empty record an empty one. Nothing here
 * explains WHY - the record cannot know - and nothing is a forecast.
 *
 * @param {object} history data/history.json
 * @returns {Array<{id: string, text: string}>}
 */
export function findings(history) {
    const out = [];
    if (!history.days || !history.days.length || !history.network) return out;
    const say = (id, text) => out.push({ id, text });
    const enough = summary => summary.measured >= MIN_FOR_FINDING;

    // One Monday is not "weekdays". Readings pile up fast - a single day gives thousands - so
    // comparisons between kinds of day also need more than one day of each kind behind them.
    let weekdays = 0;
    let weekendDays = 0;
    for (const day of history.days) {
        const dayOfWeek = new Date(day.date + 'T12:00:00Z').getUTCDay();
        if (dayOfWeek === 0 || dayOfWeek === 6) weekendDays++;
        else weekdays++;
    }

    // ---- the network as a whole
    const network = summarise(sumCounts(history.routes.map(route => route.last28)));
    if (enough(network)) {
        say('overall', 'Where a route could be judged, its buses were evenly spaced ' + pct(network.shares.even)
            + ' of the time, bunched ' + pct(network.shares.close) + ' and gapped ' + pct(network.shares.far) + '.');
    }

    // ---- frequent routes against the rest
    if (history.network.tiers) {
        const frequent = summarise(history.network.tiers.frequent);
        const other = summarise(history.network.tiers.other);
        if (enough(frequent) && enough(other)) {
            say('frequent', 'On routes scheduled every ' + (history.frequentMinutes || 15) + ' minutes or better, buses were bunched '
                + pct(frequent.shares.close) + ' of the judged time, against ' + pct(other.shares.close) + ' on the rest.');
        }
    }

    // ---- when: parts of a weekday
    const weekdayPeriods = Object.entries(history.network.when || {})
        .map(([period, types]) => ({ period, summary: summarise(types.weekday || NONE) }))
        .filter(entry => enough(entry.summary))
        .sort((a, b) => b.summary.shares.close - a.summary.shares.close);
    if (weekdayPeriods.length >= 2 && weekdays >= MIN_DAYS_OF_A_KIND) {
        const worst = weekdayPeriods[0];
        const best = weekdayPeriods[weekdayPeriods.length - 1];
        if (worst.summary.shares.close - best.summary.shares.close >= 0.02) {
            say('when', 'On weekdays, bunching was most common in ' + PERIOD_NAMES[worst.period] + ', at '
                + pct(worst.summary.shares.close) + ' of judged time, and least in ' + PERIOD_NAMES[best.period]
                + ', at ' + pct(best.summary.shares.close) + '.');
        }
    }

    // ---- weekdays against weekends
    const byType = type => summarise(sumCounts(Object.values(history.network.when || {}).map(types => types[type])));
    const weekday = byType('weekday');
    const weekend = summarise(sumCounts(Object.values(history.network.when || {}).flatMap(types => [types.saturday, types.sunday])));
    if (enough(weekday) && enough(weekend) && weekdays >= MIN_DAYS_OF_A_KIND && weekendDays >= MIN_DAYS_OF_A_KIND) {
        say('weekend', 'Buses were evenly spaced ' + pct(weekday.shares.even) + ' of judged time on weekdays and '
            + pct(weekend.shares.even) + ' at weekends.');
    }

    // ---- how much of the timetable showed up in the feed
    if (network.trips >= MIN_TRIPS) {
        // By route, both directions together: a route is either in the feed or it is not.
        const byRoute = new Map();
        for (const route of history.routes) {
            const summary = summarise(route.last28);
            const sum = byRoute.get(route.route) || byRoute.set(route.route, { trips: 0, seen: 0 }).get(route.route);
            sum.trips += summary.trips;
            sum.seen += summary.tripsSeen;
        }
        const listed = [...byRoute.values()].filter(sum => sum.trips >= MIN_TRIPS);
        const silent = listed.filter(sum => sum.seen === 0);
        const heard = listed.filter(sum => sum.seen > 0);
        let text = pct(network.reporting) + ' of scheduled trips appeared in MARTA\'s feed at any point.';
        if (silent.length && heard.length) {
            const trips = heard.reduce((total, sum) => total + sum.trips, 0);
            const seen = heard.reduce((total, sum) => total + sum.seen, 0);
            text += ' ' + silent.length + ' of ' + listed.length + ' routes never appeared at all; on the routes that did, '
                + pct(seen / trips) + ' of trips appeared.';
        }
        say('reporting', text);
    }

    // ---- the most bunched direction, and where on it
    const [top] = rankRoutes(history.routes, { sort: 'bunched' });
    if (top && top.ranked && top.summary.measured >= MIN_FOR_FINDING) {
        const where = whereBunched(top.route.where28);
        say('worst', 'The most bunched direction was route ' + top.route.route
            + (top.route.headsign ? ' toward ' + top.route.headsign : '') + ': bunched '
            + pct(top.summary.shares.close) + ' of the ' + Math.round(hoursOf(top.summary.measured, history.minutesPerCopy))
            + ' hours it was judged'
            + (where ? ', most often about ' + (where.peak * 10 + 5) + '% of the way along the route.' : '.'));
    }

    // ---- week on week
    const weeks = (history.network.weeks || []).map(summarise);
    const daysIn = history.weekDays || [];
    const whole = index => daysIn[index] >= MIN_DAYS_IN_A_WEEK;
    if (weeks.length >= 2 && enough(weeks[weeks.length - 1]) && enough(weeks[weeks.length - 2])
        && whole(weeks.length - 1) && whole(weeks.length - 2)) {
        const now = weeks[weeks.length - 1].shares.close;
        const before = weeks[weeks.length - 2].shares.close;
        say('trend', 'In the latest week buses were bunched ' + pct(now) + ' of judged time; the week before, '
            + pct(before) + '. The latest week may not be complete.');
    }
    return out;
}
