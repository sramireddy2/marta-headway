/*
 * Refuses to publish a timetable that is obviously wrong.
 *
 * Run by the Pages workflow after the export and before the deploy. A half-downloaded zip or an
 * expired feed still produces valid JSON, and a site built on it would look fine and be wrong
 * about every route. Failing here leaves yesterday's site in place instead.
 *
 *   node tools/check-site-data.mjs [site/data] [--any-day] [--now 2026-12-12T07:00:00Z]
 *
 * --any-day leaves out the one test that is about today: whether the timetable covers it. The
 * record is not about today. It counts hours that are already over, and tools/history/build.mjs
 * asks of each one whether the timetable covers that hour's day. A timetable that ran out at
 * midnight is still the right one for the hours before midnight.
 *
 * --now pretends it is some other moment, for trying this out.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeShapes, Timetable, agencyClock } from '../site/core/timetable.js';

const args = process.argv.slice(2);
const anyDay = args.includes('--any-day');
const nowAt = args.indexOf('--now');
const now = nowAt >= 0 ? Date.parse(args[nowAt + 1]) : Date.now();
if (Number.isNaN(now)) throw new Error('--now needs a time such as 2026-12-12T07:00:00Z');
const dir = args.find((arg, i) => !arg.startsWith('--') && i !== nowAt + 1) || 'site/data';

const shapes = decodeShapes(JSON.parse(readFileSync(join(dir, 'shapes.json'), 'utf8')));
const timetable = new Timetable(JSON.parse(readFileSync(join(dir, 'timetable.json'), 'utf8')), shapes);

const problems = [];
if (timetable.routes.length < 20) problems.push('only ' + timetable.routes.length + ' routes');
if (timetable.tripIndex.size < 1000) problems.push('only ' + timetable.tripIndex.size + ' trips');
if (shapes.size < 20) problems.push('only ' + shapes.size + ' shapes');

const clock = agencyClock(now);
const coversToday = timetable.covers(clock.dateKey);
if (!coversToday && !anyDay) {
    problems.push('the timetable is published for ' + timetable.validFrom + ' to ' + timetable.validTo
        + ', which does not include today (' + clock.dateKey + ')');
}

// At noon on the next weekday a real feed has a scheduled frequency for most of its routes.
const noon = { ...clock, secondsOfDay: 12 * 3600 };
let scheduled = 0;
for (const group of timetable.byGroup.keys()) {
    if (timetable.scheduledFor(group, noon)) scheduled++;
}

console.log(timetable.routes.length + ' routes, ' + timetable.tripIndex.size + ' trips, '
    + shapes.size + ' shapes; valid ' + timetable.validFrom + ' to ' + timetable.validTo
    + '; ' + scheduled + ' of ' + timetable.byGroup.size + ' directions have a schedule at noon today');
if (!coversToday && anyDay) {
    console.log('The timetable does not include today (' + clock.dateKey + '). Hours it does cover can still be counted.');
}

if (problems.length) {
    console.error('Not publishing: ' + problems.join('; '));
    process.exit(1);
}
