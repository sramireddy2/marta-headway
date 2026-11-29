/*
 * Rolls the daily record up into the one file the site publishes.
 *
 *   node tools/history/rollup.mjs history-data site/data/history.json
 *
 * Reads the per-day files build.mjs writes and adds them up over the last 7 and 28 days, per
 * route and direction, and per part of the day. Run by the Pages workflow just before it
 * publishes, so https://.../data/history.json always matches the record.
 *
 * Given a third argument (site/data/days) it also copies every day's file there, with an
 * index.json listing the dates, so anyone can fetch one day in full.
 *
 * With no record yet it writes an empty file, not nothing: a page that asks for the history must
 * get an answer either way.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { COUNTS, PERIODS } from './record.mjs';

const [recordDir, outFile, daysOut] = process.argv.slice(2);
if (!recordDir || !outFile) {
    console.error('usage: node tools/history/rollup.mjs <record dir> <out file>');
    process.exit(1);
}

const daysDir = join(recordDir, 'days');
const days = [];
if (existsSync(daysDir)) {
    for (const name of readdirSync(daysDir).sort()) {
        if (name.endsWith('.json')) days.push(JSON.parse(readFileSync(join(daysDir, name), 'utf8')));
    }
}

const recent = days.slice(-28);
const lastWeek = new Set(days.slice(-7).map(day => day.date));
const add = (into, from) => { for (let i = 0; i < into.length; i++) into[i] += from[i] || 0; };

const groups = new Map();
for (const day of recent) {
    for (const [key, counts] of Object.entries(day.groups)) {
        let group = groups.get(key);
        if (!group) {
            groups.set(key, group = {
                group: key, route: counts.route, direction: counts.direction, headsign: counts.headsign,
                last7: COUNTS.map(() => 0), last28: COUNTS.map(() => 0),
                periods28: Object.fromEntries(PERIODS.map(([name]) => [name, COUNTS.map(() => 0)]))
            });
        }
        if (counts.headsign) group.headsign = counts.headsign;
        const total = COUNTS.map(name => counts[name]);
        add(group.last28, total);
        if (lastWeek.has(day.date)) add(group.last7, total);
        for (const [period, values] of Object.entries(counts.periods)) {
            if (group.periods28[period]) add(group.periods28[period], values);
        }
    }
}

const out = {
    v: 1,
    generatedAt: new Date().toISOString(),
    // What every number below is a count of, and how to read it.
    counts: COUNTS,
    minutesPerCopy: days.length ? days[days.length - 1].minutesPerCopy : 2,
    from: recent.length ? recent[0].date : null,
    to: recent.length ? recent[recent.length - 1].date : null,
    // One line per day: how much of the day was recorded, and the network as a whole.
    days: recent.map(day => ({ date: day.date, hours: day.hours.length, ...day.network })),
    routes: [...groups.values()].sort((a, b) => a.group.localeCompare(b.group, 'en', { numeric: true }))
};

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(out) + '\n');

if (daysOut) {
    mkdirSync(daysOut, { recursive: true });
    for (const day of days) writeFileSync(join(daysOut, day.date + '.json'), JSON.stringify(day) + '\n');
    writeFileSync(join(daysOut, 'index.json'), JSON.stringify({ v: 1, days: days.map(day => day.date) }) + '\n');
}
console.log('history.json: ' + recent.length + ' days (' + (out.from || '-') + ' to ' + (out.to || '-') + '), '
    + out.routes.length + ' route directions');
