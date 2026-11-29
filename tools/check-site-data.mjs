/*
 * Refuses to publish a timetable that is obviously wrong.
 *
 * Run by the Pages workflow after the export and before the deploy. A half-downloaded zip or an
 * expired feed still produces valid JSON, and a site built on it would look fine and be wrong
 * about every route. Failing here leaves yesterday's site in place instead.
 *
 *   node tools/check-site-data.mjs [site/data]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeShapes, Timetable, agencyClock } from '../site/core/timetable.js';

const dir = process.argv[2] || 'site/data';
const shapes = decodeShapes(JSON.parse(readFileSync(join(dir, 'shapes.json'), 'utf8')));
const timetable = new Timetable(JSON.parse(readFileSync(join(dir, 'timetable.json'), 'utf8')), shapes);

const problems = [];
if (timetable.routes.length < 20) problems.push('only ' + timetable.routes.length + ' routes');
if (timetable.tripIndex.size < 1000) problems.push('only ' + timetable.tripIndex.size + ' trips');
if (shapes.size < 20) problems.push('only ' + shapes.size + ' shapes');

const clock = agencyClock(Date.now());
if (!timetable.covers(clock.dateKey)) {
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

if (problems.length) {
    console.error('Not publishing: ' + problems.join('; '));
    process.exit(1);
}
