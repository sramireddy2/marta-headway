/*
 * Rolls the daily record up into the one file the site publishes.
 *
 *   node tools/history/rollup.mjs history-data site/data/history.json [site/data/days]
 *
 * Reads the per-day files build.mjs writes and adds them up the ways the record page needs:
 *
 *   per route and direction   the last 7 and 28 days; by part of the day; weekdays against
 *                             Saturdays and Sundays; week by week; where along the route the
 *                             bunching was; how often it is scheduled to run
 *   for the whole network     day by day; part of the day against kind of day; frequent routes
 *                             against the rest; week by week
 *
 * Everything stays a count (see COUNTS in record.mjs). Shares are worked out by whoever reads
 * the file, so nobody downstream has to trust a percentage they cannot check.
 *
 * Run by the Pages workflow just before it publishes, so https://.../data/history.json always
 * matches the record. Given a third argument it also copies every day's file there, with an
 * index.json listing the dates, so anyone can fetch one day in full.
 *
 * With no record yet it writes an empty file, not nothing: a page that asks for the history must
 * get an answer either way.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { COUNTS, PERIODS, WHERE_BINS, METHOD } from './record.mjs';

/** A route scheduled this often or better, on average while it was being judged, is "frequent". */
const FREQUENT_MINUTES = 15;

/** How many weeks of week-by-week figures are published. */
const WEEKS = 8;

const [recordDir, outFile, daysOut] = process.argv.slice(2);
if (!recordDir || !outFile) {
    console.error('usage: node tools/history/rollup.mjs <record dir> <out file> [days out dir]');
    process.exit(1);
}

const daysDir = join(recordDir, 'days');
const everyDay = [];
if (existsSync(daysDir)) {
    for (const name of readdirSync(daysDir).sort()) {
        if (name.endsWith('.json')) everyDay.push(JSON.parse(readFileSync(join(daysDir, name), 'utf8')));
    }
}
// Only days counted the current way are added up. A day counted an older way that could not be
// counted again (see build.mjs) is still published in full, and named here, but its numbers do
// not mean the same thing and are kept out of every total.
const days = everyDay.filter(day => (day.method || 1) === METHOD);
const olderMethod = everyDay.filter(day => (day.method || 1) !== METHOD).map(day => day.date);

const blank = () => COUNTS.map(() => 0);
const add = (into, from) => { for (let i = 0; i < into.length; i++) into[i] += (from && from[i]) || 0; };
const totalOf = counts => COUNTS.map(name => counts[name] || 0);

const DAY_TYPES = ['weekday', 'saturday', 'sunday'];
function dayType(date) {
    const day = new Date(date + 'T12:00:00Z').getUTCDay();
    return day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'weekday';
}

/** The Monday of the week a date falls in. */
function weekOf(date) {
    const d = new Date(date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
}

const recent = days.slice(-28);
const recentDates = new Set(recent.map(day => day.date));
const lastWeek = new Set(days.slice(-7).map(day => day.date));
const weeks = [...new Set(days.map(day => weekOf(day.date)))].slice(-WEEKS);
const weekIndex = new Map(weeks.map((week, i) => [week, i]));

const groups = new Map();
const network = {
    // Part of the day against kind of day: when the bunching happens.
    when: Object.fromEntries(PERIODS.map(([period]) => [period, Object.fromEntries(DAY_TYPES.map(type => [type, blank()]))])),
    weeks: weeks.map(blank)
};

for (const day of days) {
    const type = dayType(day.date);
    const week = weekIndex.get(weekOf(day.date));
    const inRecent = recentDates.has(day.date);

    for (const [key, counts] of Object.entries(day.groups)) {
        let group = groups.get(key);
        if (!group) {
            groups.set(key, group = {
                group: key, route: counts.route, direction: counts.direction, headsign: counts.headsign,
                last7: blank(), last28: blank(),
                periods28: Object.fromEntries(PERIODS.map(([name]) => [name, blank()])),
                dayTypes28: Object.fromEntries(DAY_TYPES.map(name => [name, blank()])),
                weeks: weeks.map(blank),
                where28: new Array(WHERE_BINS).fill(0),
                wait28: [0, 0],
                headwaySeconds: 0
            });
        }
        if (counts.headsign) group.headsign = counts.headsign;
        const total = totalOf(counts);

        if (week !== undefined) {
            add(group.weeks[week], total);
            add(network.weeks[week], total);
        }
        if (!inRecent) continue;

        add(group.last28, total);
        add(group.dayTypes28[type], total);
        if (lastWeek.has(day.date)) add(group.last7, total);
        for (const [period, values] of Object.entries(counts.periods || {})) {
            if (!group.periods28[period]) continue;
            add(group.periods28[period], values);
            add(network.when[period][type], values);
        }
        add(group.where28, counts.where);
        add(group.wait28, counts.wait);
        group.headwaySeconds += counts.headway || 0;
    }
}

const MEASURED = COUNTS.indexOf('measured');
const routes = [...groups.values()]
    .sort((a, b) => a.group.localeCompare(b.group, 'en', { numeric: true }))
    .map(group => {
        const { headwaySeconds, ...rest } = group;
        const measured = group.last28[MEASURED];
        // The scheduled gap, averaged over the moments the route was being judged.
        const headwayMinutes = measured > 0 && headwaySeconds > 0
            ? Math.round(headwaySeconds / measured / 6) / 10 : null;
        return { ...rest, headwayMinutes, frequent: headwayMinutes !== null && headwayMinutes <= FREQUENT_MINUTES + 0.5 };
    });

// Frequent routes against the rest, over the same 28 days.
network.tiers = { frequent: blank(), other: blank() };
for (const route of routes) add(network.tiers[route.frequent ? 'frequent' : 'other'], route.last28);

const out = {
    v: 1,
    generatedAt: new Date().toISOString(),
    // What every array of numbers below is a count of, in order, and how to read it.
    counts: COUNTS,
    // Which way of counting these days were made by, and the days left out for being older.
    method: METHOD,
    olderMethod,
    minutesPerCopy: days.length ? days[days.length - 1].minutesPerCopy : 2,
    frequentMinutes: FREQUENT_MINUTES,
    from: recent.length ? recent[0].date : null,
    to: recent.length ? recent[recent.length - 1].date : null,
    // One line per day: how much of the day was recorded, and the network as a whole.
    days: recent.map(day => ({ date: day.date, hours: day.hours.length, ...day.network })),
    // The Monday each week starts on; every "weeks" array below lines up with this one.
    weeks,
    // How many days of each of those weeks are in the record, so a week of one day is not
    // mistaken for a week.
    weekDays: weeks.map(week => days.filter(day => weekOf(day.date) === week).length),
    network,
    routes
};

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(out) + '\n');

if (daysOut) {
    mkdirSync(daysOut, { recursive: true });
    for (const day of everyDay) writeFileSync(join(daysOut, day.date + '.json'), JSON.stringify(day) + '\n');
    writeFileSync(join(daysOut, 'index.json'), JSON.stringify({ v: 1, days: everyDay.map(day => day.date) }) + '\n');
}

console.log('history.json: ' + recent.length + ' days (' + (out.from || '-') + ' to ' + (out.to || '-') + '), '
    + out.routes.length + ' route directions, ' + routes.filter(route => route.frequent).length + ' of them frequent');
