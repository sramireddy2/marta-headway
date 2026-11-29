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
    SCHEDULED = 7, MATCHED = 8;

const NONE = [0, 0, 0, 0, 0, 0, 0, 0, 0];

/** A direction is ranked on its spacing only if judged in at least this many readings: two hours. */
export const MIN_MEASURED = 60;

/** ...and on how much of its service reported only with this many scheduled trip-readings. */
export const MIN_SCHEDULED = 120;

/** A comparison between two groups is only stated when each has this many judged readings. */
export const MIN_FOR_FINDING = 300;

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
 * @param {number[]} counts seen, measured, together, bunched, even, spread, longGap, scheduled, matched
 * @returns {{seen, measured, judged, scheduled, reporting, shares}}
 *          shares are fractions of `measured` and null when nothing was measured;
 *          reporting is matched / scheduled and null when nothing was scheduled
 */
export function summarise(counts) {
    const measured = counts[MEASURED] || 0;
    const scheduled = counts[SCHEDULED] || 0;
    const out = {
        seen: counts[SEEN] || 0, measured, judged: measured >= MIN_MEASURED, shares: null,
        scheduled,
        // Two buses reporting the same trip would push this over 1. It is a share; cap it.
        reporting: scheduled > 0 ? Math.min(1, (counts[MATCHED] || 0) / scheduled) : null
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

const byRouteNumber = (a, b) => a.route.group.localeCompare(b.route.group, 'en', { numeric: true });

/**
 * Every direction, in the order asked for.
 *
 * Each row says whether it is `ranked`. For the spacing orders that means judged for at least
 * MIN_MEASURED readings; for "reported", scheduled for at least MIN_SCHEDULED trip-readings.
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
        if (!counts[SEEN] && !counts[SCHEDULED]) continue;
        const summary = summarise(counts);
        const ranked = sort === 'route' ? true
            : sort === 'reported' ? summary.scheduled >= MIN_SCHEDULED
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
 *   reporting  of the trips the timetable had under way, how many had a bus in the feed
 *
 * Either is null when its denominator is zero - a day with no judged readings has no "even
 * share", which is different from an even share of nought.
 */
export function dayShares(day) {
    return {
        even: day.measured > 0 ? day.even / day.measured : null,
        reporting: day.scheduled > 0 ? day.matched / day.scheduled : null
    };
}

/** The same two shares over several days, weighted by how much each day recorded. */
export function totals(days) {
    const sum = { copies: 0, hours: 0, measured: 0, even: 0, scheduled: 0, matched: 0 };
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
    if (weekdayPeriods.length >= 2) {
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
    if (enough(weekday) && enough(weekend)) {
        say('weekend', 'Buses were evenly spaced ' + pct(weekday.shares.even) + ' of judged time on weekdays and '
            + pct(weekend.shares.even) + ' at weekends.');
    }

    // ---- how much of the timetable showed up in the feed
    if (network.scheduled >= MIN_SCHEDULED) {
        const thin = history.routes
            .map(route => summarise(route.last28))
            .filter(summary => summary.scheduled >= MIN_SCHEDULED && summary.reporting < 0.5).length;
        const listed = history.routes.filter(route => summarise(route.last28).scheduled >= MIN_SCHEDULED).length;
        say('reporting', pct(network.reporting) + ' of the trips in the timetable had a bus reporting in MARTA\'s feed. On '
            + thin + ' of ' + listed + ' route directions, fewer than half did.');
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
    if (weeks.length >= 2 && enough(weeks[weeks.length - 1]) && enough(weeks[weeks.length - 2])) {
        const now = weeks[weeks.length - 1].shares.close;
        const before = weeks[weeks.length - 2].shares.close;
        say('trend', 'In the latest week buses were bunched ' + pct(now) + ' of judged time; the week before, '
            + pct(before) + '. The latest week may not be complete.');
    }
    return out;
}
