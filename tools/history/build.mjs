/*
 * Brings the daily record up to date.
 *
 *   node tools/history/build.mjs --out history-data [--data site/data] [--relay URL]
 *                                [--from-dir DIR] [--max-hours N]
 *
 * Asks the relay for each hour of archived copies since the last run, and the lists of cancelled
 * trips kept beside them, replays them (record.mjs) and adds the result to one small file per day:
 *
 *   history-data/days/2026-11-29.json    the record for that day
 *   history-data/state.json              how far the record has got
 *
 * Run by .github/workflows/history.yml a few times a day. It is safe to run at any time and any
 * number of times: an hour already in the record is never counted again, and an hour the relay
 * could not be reached for is left for the next run.
 *
 * When the way of counting changes (METHOD in record.mjs), days counted the old way are counted
 * again from the relay's copies, as far back as it still has them and the timetable still covers
 * them. A day's old file stays where it is until its replacement is written, so a run that fails
 * part-way loses nothing. Older days are left exactly as they are and the rollup keeps them out
 * of the totals.
 *
 * --from-dir reads <DIR>/<hour>.bin and <DIR>/trips/<hour>.bin instead of asking the relay, and --now pretends it is some
 * other moment (an ISO time). Both are for trying it out locally and for the tests.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { decodeShapes, Timetable, agencyClock } from '../../site/core/timetable.js';
import { decodeBundle } from '../../worker/bundle.js';
import { Recorder, serialiseDay, METHOD } from './record.mjs';

/** The relay keeps copies for three weeks; there is nothing older to ask for. */
const KEPT_DAYS = 21;

/** An hour is asked for once it has been over this long, so its last copy has been written. */
const SETTLE_MS = 70 * 60_000;

const HOUR_MS = 3_600_000;

/**
 * An hour that comes after the timetable has run out waits for the next timetable for as long as
 * the relay still has its copies, less a day so that none expires in the middle of a run. On the
 * morning MARTA's timetable changes, the site is still serving the old one for a few hours; and
 * if MARTA is late with the new one, the hours since are not thrown away for want of patience.
 */
const WAIT_FOR_NEXT_TIMETABLE_MS = (KEPT_DAYS - 1) * 24 * HOUR_MS;

/**
 * An hour the timetable does not cover for any other reason - it began after that day, or has a
 * hole there - is not going to be covered by a later one either. It is left a few days in case
 * the wrong timetable was published by mistake, then given up on so the record can move on.
 */
const WAIT_FOR_A_CORRECTION_MS = 3 * 24 * HOUR_MS;

/**
 * With no record yet, look this far back. Every hour asked for costs the relay one of its 1,000
 * daily listings of the archive, so the first run does not go looking through three empty weeks.
 */
const FIRST_RUN_HOURS = 72;

function options(argv) {
    const out = { data: 'site/data', maxHours: KEPT_DAYS * 24 + 24, retryMs: 2000 };
    for (let i = 0; i < argv.length; i += 2) {
        const name = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        out[name] = argv[i + 1];
    }
    if (!out.out) throw new Error('say where the record lives with --out');
    out.maxHours = Number(out.maxHours);
    out.retryMs = Number(out.retryMs);
    return out;
}

const hourKey = epochMs => new Date(epochMs).toISOString().slice(0, 13);

/** The relay's address, taken from the site's own configuration unless one is given. */
async function relayBase(given) {
    if (given) return given.replace(/\/+$/, '');
    const { FEED_URL } = await import('../../site/config.js');
    if (!FEED_URL) throw new Error('site/config.js has no FEED_URL, so there is no relay to ask');
    return new URL(FEED_URL).origin;
}

/** @returns {Promise<Uint8Array|null|undefined>} the hour, null if nothing was recorded, undefined if unreachable */
async function fetchHour(base, name, retryMs) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const response = await fetch(base + '/archive/' + name, { signal: AbortSignal.timeout(30_000) });
            if (response.status === 404) return null;
            if (response.ok) return new Uint8Array(await response.arrayBuffer());
            console.warn(name + ': the relay answered HTTP ' + response.status + ' (attempt ' + attempt + ')');
        } catch (error) {
            console.warn(name + ': ' + error.message + ' (attempt ' + attempt + ')');
        }
        await new Promise(resolve => setTimeout(resolve, attempt * retryMs));
    }
    return undefined;
}

function readHourFile(dir, name) {
    const file = join(dir, name + '.bin');
    return existsSync(file) ? new Uint8Array(readFileSync(file)) : null;
}

/** The lists in a bundle. One that cannot be read costs the hour its cancellations, not its copies. */
function listsIn(hour, bundle) {
    try {
        return bundle ? decodeBundle(bundle) : [];
    } catch (error) {
        console.warn(hour + ': the lists of cancelled trips could not be read: ' + error.message);
        return [];
    }
}

async function main() {
    const opts = options(process.argv.slice(2));
    const daysDir = join(opts.out, 'days');
    mkdirSync(daysDir, { recursive: true });

    const shapes = decodeShapes(JSON.parse(readFileSync(join(opts.data, 'shapes.json'), 'utf8')));
    const timetable = new Timetable(JSON.parse(readFileSync(join(opts.data, 'timetable.json'), 'utf8')), shapes);

    const stateFile = join(opts.out, 'state.json');
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { v: 1, lastHour: null };

    const days = new Map();
    for (const name of readdirSync(daysDir)) {
        if (!name.endsWith('.json')) continue;
        const day = JSON.parse(readFileSync(join(daysDir, name), 'utf8'));
        days.set(day.date, day);
    }
    const now = opts.now ? Date.parse(opts.now) : Date.now();
    const lastSettled = Math.floor((now - SETTLE_MS) / HOUR_MS) * HOUR_MS;
    let next = state.lastHour
        ? Date.parse(state.lastHour + ':00:00Z') + HOUR_MS
        : Math.floor((now - FIRST_RUN_HOURS * HOUR_MS) / HOUR_MS) * HOUR_MS;

    // If the record fell further behind than the relay keeps copies, those hours are gone.
    const earliest = lastSettled - (opts.maxHours - 1) * HOUR_MS;

    // Days counted an older way are counted again, if every copy they were made from can still
    // be had: the relay keeps them three weeks, less a day here so none expires half-way through.
    // Such a day is forgotten here but its file is left alone: it is replaced when the new count
    // is written, and only then. The record's place is moved back at once, so that a run which
    // stops before it gets there leaves the next one knowing where to start.
    const oldestKept = Math.max(now - (KEPT_DAYS - 1) * 24 * HOUR_MS, earliest);
    const recounted = [];
    for (const [date, day] of [...days].sort()) {
        if ((day.method || 1) === METHOD || !day.hours.length) continue;
        const first = Date.parse(day.hours[0] + ':00:00Z');
        if (first < oldestKept || !timetable.covers(date.replace(/-/g, ''))) continue;
        days.delete(date);
        recounted.push({ date, lastHour: day.hours[day.hours.length - 1] });
        if (first < next) {
            next = first;
            state.lastHour = hourKey(first - HOUR_MS);
        }
    }
    if (recounted.length) {
        console.log('Counting again, by method ' + METHOD + ': ' + recounted.map(day => day.date).join(', ') + '.');
    }
    next = Math.max(next, earliest);

    const recorder = new Recorder(timetable, days);
    const base = opts.fromDir ? null : await relayBase(opts.relay);
    const hourBundle = hour => opts.fromDir ? readHourFile(opts.fromDir, hour) : fetchHour(base, hour, opts.retryMs);
    const tally = { hours: 0, withCopies: 0, copies: 0, lists: 0, noTimetable: 0 };

    // Whether a bus is moving is judged against the copy before, and which pass of a street it
    // is on by where it has been since its trip began. So the engine is shown the whole of the
    // hour before the first one counted. Without that the first copy of every run would be
    // judged cold; with only the last few copies, as it was at first, a bus on a path that uses
    // one road twice could be placed differently depending on where a run happened to start,
    // and the record would not come out the same counted in one run as in eight.
    if (next <= lastSettled) {
        const before = await hourBundle(hourKey(next - HOUR_MS));
        if (before) recorder.warmUp(decodeBundle(before));
    }

    for (; next <= lastSettled; next += HOUR_MS) {
        const hour = hourKey(next);
        const [bundle, listBundle] = await Promise.all([hourBundle(hour), hourBundle('trips/' + hour)]);
        if (bundle === undefined || listBundle === undefined) {
            console.warn('Stopping at ' + hour + ': the relay could not be reached. The next run picks up here.');
            break;
        }
        // Judged against a timetable that was not in force that day, every verdict would be
        // wrong. Such an hour waits for the site to be serving the right timetable: as long as
        // its copies are kept if the timetable has simply run out, a few days otherwise. After
        // that it is left out of the record and said so, not guessed at.
        const dateKey = agencyClock(next).dateKey;
        const covered = !bundle || timetable.covers(dateKey);
        const patience = timetable.endsBefore(dateKey) ? WAIT_FOR_NEXT_TIMETABLE_MS : WAIT_FOR_A_CORRECTION_MS;
        if (!covered && now - next < patience) {
            console.warn('Stopping at ' + hour + ': the timetable the site is serving does not cover that day yet. '
                + 'The next run picks up here.');
            break;
        }
        tally.hours++;
        state.lastHour = hour;
        if (!bundle) continue;
        if (!covered) {
            tally.noTimetable++;
            continue;
        }
        const copies = decodeBundle(bundle);
        const lists = listsIn(hour, listBundle);
        if (recorder.addHour(hour, copies, lists)) {
            tally.withCopies++;
            tally.copies += copies.length;
            tally.lists += lists.length;
        }
    }

    for (const date of recorder.touched) {
        writeFileSync(join(daysDir, date + '.json'), serialiseDay(recorder.days.get(date)));
    }
    // A day that was to be counted again and turned out to have no copies left has nothing to
    // replace it. Once the run has got past it, the old count goes: it cannot be made good.
    for (const { date, lastHour } of recounted) {
        if (!recorder.touched.has(date) && state.lastHour >= lastHour) unlinkSync(join(daysDir, date + '.json'));
    }
    writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');

    console.log('Looked at ' + tally.hours + ' hours; ' + tally.withCopies + ' had copies (' + tally.copies
        + ' in all) and ' + tally.lists + ' lists of cancelled trips, ' + tally.noTimetable + ' fell outside the timetable. Record is complete through '
        + (state.lastHour || 'nothing yet') + ' UTC; days written: '
        + ([...recorder.touched].sort().join(', ') || 'none') + '.');
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
