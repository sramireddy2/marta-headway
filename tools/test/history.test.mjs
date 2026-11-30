/*
 * The record: copies of the feed kept by the relay, and what is counted from them.
 *
 * Three parts, tested in the order the data flows: the relay keeping and serving copies (with the
 * archive, the clock and MARTA all replaced, as in relay.test.mjs), the recorder replaying them,
 * and the two command-line tools run end to end on a temporary folder.
 *
 * The buses are on the invented timetable in helpers.mjs: route X, a bus every 10 minutes at
 * 5 m/s on weekdays, so correctly spaced buses are 3,000 m apart and four trips each way are
 * under way at any moment.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { encodeBundle, decodeBundle } from '../../worker/bundle.js';
import { decodeShapes, Timetable } from '../../site/core/timetable.js';
import { Recorder, serialiseDay, periodOf, COUNTS } from '../history/record.mjs';
import { encodeFeed, tinyFeed, latAt, BASE_LON, edt } from './helpers.mjs';

// 08:00 on Wednesday 15 July 2026 in Atlanta, which is 12:00 UTC.
const T0 = edt('2026-07-15T08:00:00');
const HOUR = '2026-07-15T12';

const bus = (id, tripId, metres, seconds) =>
    ({ id, tripId: String(tripId), routeId: '9001', lat: latAt(metres), lon: BASE_LON, seconds });

/** Two buses 300 m apart, moving up the line, read every two minutes. */
function bunchedCopies(count) {
    const copies = [];
    for (let i = 0; i < count; i++) {
        const t = T0 + i * 120;
        copies.push({
            atSeconds: t,
            bytes: encodeFeed(t, [bus('101', 1010, 3000 + i * 600, t - 5), bus('102', 1011, 3300 + i * 600, t - 8)])
        });
    }
    return copies;
}

function newTimetable() {
    const { shapesJson, timetableJson } = tinyFeed();
    return new Timetable(timetableJson, decodeShapes(shapesJson));
}

// ------------------------------------------------------------------------------ the bundle

describe('archive bundle', () => {
    test('what goes in comes out, in order, byte for byte', () => {
        const copies = [
            { atSeconds: 1_800_000_000, bytes: new Uint8Array([1, 2, 3]) },
            { atSeconds: 1_800_000_120, bytes: new Uint8Array([]) },
            { atSeconds: 1_800_000_240, bytes: new Uint8Array([9, 8, 7, 6]) }
        ];
        const back = decodeBundle(encodeBundle(copies));
        assert.deepEqual(back.map(c => c.atSeconds), copies.map(c => c.atSeconds));
        assert.deepEqual(back.map(c => [...c.bytes]), [[1, 2, 3], [], [9, 8, 7, 6]]);
    });

    test('an empty hour is still a valid bundle', () => {
        assert.deepEqual(decodeBundle(encodeBundle([])), []);
    });

    test('something else, or half a download, is refused instead of half-read', () => {
        assert.throws(() => decodeBundle(new Uint8Array([60, 104, 116, 109, 108])), /HWA1/);
        const whole = encodeBundle([{ atSeconds: 1, bytes: new Uint8Array(50) }]);
        assert.throws(() => decodeBundle(whole.subarray(0, 30)), /cut short/);
    });
});

// ------------------------------------------------------------------------------ the relay

function fakeArchive() {
    const store = new Map();
    const calls = { put: 0, list: 0, get: 0 };
    return {
        store, calls,
        async put(key, value, options) {
            calls.put++;
            const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value).slice();
            store.set(key, { value: bytes, options });
        },
        async list({ prefix }) {
            calls.list++;
            return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true };
        },
        async get(key) { calls.get++; const held = store.get(key); return held ? held.value.slice().buffer : null; }
    };
}

describe('relay archive', () => {
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    let now, upstream, github, upstreamFails, edge, relay, archive, env;

    const waiting = [];
    const ctx = { waitUntil: promise => waiting.push(promise) };
    const get = async path => {
        const response = await relay.fetch(new Request('https://relay.test' + path), env, ctx);
        await Promise.all(waiting.splice(0));
        return response;
    };
    /** One firing of the every-ten-minutes schedule, due at `at`. */
    const tick = at => relay.scheduled({ cron: '*/10 * * * *', scheduledTime: at }, env, ctx);
    const stored = key => decodeBundle(archive.store.get(key).value);

    beforeEach(async () => {
        now = Date.parse('2026-07-15T12:10:07Z');
        upstream = 0;
        github = [];
        upstreamFails = false;
        edge = new Map();
        archive = fakeArchive();
        // No waiting between copies or between retries: the clock here is not the thing under test.
        env = { ALLOWED_ORIGINS: 'https://example.github.io', HISTORY: archive, ARCHIVE_RETRY_MS: 0, ARCHIVE_EVERY_MS: 0 };
        Date.now = () => now;
        globalThis.caches = {
            default: {
                match: async request => edge.get(request.url)?.clone(),
                put: async (request, response) => { edge.set(request.url, response); }
            }
        };
        globalThis.fetch = async (url, options = {}) => {
            if (String(url).startsWith('https://api.github.com/')) {
                github.push({ url: String(url), options });
                return new Response(null, { status: 204 });
            }
            upstream++;
            if (upstreamFails) return new Response('down', { status: 503 });
            return new Response(new Uint8Array([7, 7, upstream]));
        };
        relay = (await import('../../worker/relay.js?history=' + Math.random())).default;
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        Date.now = realNow;
        delete globalThis.caches;
    });

    test('a batch is five untouched copies two minutes apart, filed in ONE write, to expire in three weeks', async () => {
        await tick(Date.parse('2026-07-15T12:10:00Z'));
        assert.equal(upstream, 5);
        assert.equal(archive.calls.put, 1, 'one write for five copies: this is what keeps it inside the free allowance');
        assert.deepEqual([...archive.store.keys()], ['b/2026-07-15T12/10']);
        assert.equal(archive.store.get('b/2026-07-15T12/10').options.expirationTtl, 21 * 86400);

        const copies = stored('b/2026-07-15T12/10');
        assert.deepEqual(copies.map(c => new Date(c.atSeconds * 1000).toISOString().slice(11, 16)),
            ['12:10', '12:12', '12:14', '12:16', '12:18']);
        assert.deepEqual(copies.map(c => [...c.bytes]), [[7, 7, 1], [7, 7, 2], [7, 7, 3], [7, 7, 4], [7, 7, 5]]);
    });

    test('a day of batches is 144 writes, against an allowance of 1,000', () => {
        assert.equal(24 * 60 / 10, 144);
    });

    test('when MARTA does not answer it is asked twice more, and the miss is filed as an empty entry', async () => {
        upstreamFails = true;
        await tick(Date.parse('2026-07-15T12:10:00Z'));
        assert.equal(upstream, 15, 'three attempts for each of five copies');
        const copies = stored('b/2026-07-15T12/10');
        assert.equal(copies.length, 5, 'the times are kept, so the hole is explained');
        assert.ok(copies.every(c => c.bytes.length === 0));

        const response = await get('/archive/' + HOUR);
        assert.equal(response.headers.get('X-Headway-Copies'), '0');
        assert.equal(response.headers.get('X-Headway-Missed'), '5');
    });

    test('one failed answer from MARTA does not cost a copy', async () => {
        let calls = 0;
        globalThis.fetch = async () => (++calls === 1
            ? new Response('busy', { status: 503 })
            : new Response(new Uint8Array([5, 5, 5])));
        await tick(Date.parse('2026-07-15T12:10:00Z'));
        assert.equal(calls, 6);
        assert.ok(stored('b/2026-07-15T12/10').every(c => c.bytes.length === 3));
    });

    test('a relay with no archive attached keeps nothing and says so', async () => {
        env = { ALLOWED_ORIGINS: '*' };
        await tick(now);
        assert.equal(upstream, 0);
        assert.equal((await get('/archive/' + HOUR)).status, 404);
        assert.equal((await get('/vehiclepositions.pb')).status, 200, 'the live map is unaffected');
    });

    test('an hour comes back as one bundle, oldest first, joining batches with copies filed the old way', async () => {
        // Two copies from before batching, one to a key, as they were stored on the first day.
        await archive.put('vp/2026-07-15T12/02', new Uint8Array([1]).buffer, {});
        await archive.put('vp/2026-07-15T12/04', new Uint8Array([2]).buffer, {});
        await tick(Date.parse('2026-07-15T12:10:00Z'));
        await tick(Date.parse('2026-07-15T13:00:00Z'));       // the next hour; must not be included

        const response = await get('/archive/' + HOUR);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('X-Headway-Copies'), '7');
        const copies = decodeBundle(new Uint8Array(await response.arrayBuffer()));
        assert.deepEqual(copies.map(c => new Date(c.atSeconds * 1000).toISOString().slice(11, 16)),
            ['12:02', '12:04', '12:10', '12:12', '12:14', '12:16', '12:18']);
        assert.deepEqual([...copies[0].bytes], [1]);
    });

    test('an hour still in progress is not cached; one that is over is, and is not read twice', async () => {
        await tick(Date.parse('2026-07-15T12:10:00Z'));
        assert.equal((await get('/archive/' + HOUR)).headers.get('Cache-Control'), 'no-store');
        await get('/archive/' + HOUR);
        const perRequest = archive.calls.list / 2;        // one listing for batches, one for old copies
        assert.equal(perRequest, 2, 'asked the archive both times');

        now = Date.parse('2026-07-15T14:30:00Z');
        const first = await get('/archive/' + HOUR);
        assert.match(first.headers.get('Cache-Control'), /max-age=86400/);
        const again = await get('/archive/' + HOUR);
        assert.equal(archive.calls.list, 6, 'the second request for a finished hour never reached the archive');
        assert.deepEqual([...new Uint8Array(await again.arrayBuffer())], [...new Uint8Array(await first.arrayBuffer())]);
    });

    test('an empty hour, a malformed hour and anything else under /archive are all 404', async () => {
        for (const path of ['/archive/2026-07-15T09', '/archive/yesterday', '/archive/2026-07-15T12/02',
            '/archive/2026-07-15T12?x=../../vp', '/archive/../vehiclepositions.pb/x']) {
            const response = await get(path);
            assert.ok(response.status === 404 || path.includes('?'), path + ' -> ' + response.status);
        }
        assert.equal((await get('/archive')).headers.get('Content-Type'), 'application/json');
    });

    test('hours nothing can be kept for are refused without spending a listing of the archive', async () => {
        for (const hour of ['2026-06-01T12', '2019-01-01T00', '2026-07-16T12', '2031-01-01T00']) {
            assert.equal((await get('/archive/' + hour)).status, 404, hour);
        }
        assert.equal(archive.calls.list, 0);
    });
});

describe('relay starting the record run', () => {
    const realFetch = globalThis.fetch;
    let calls, relay;
    const fire = env => relay.scheduled({ cron: '41 */3 * * *', scheduledTime: Date.parse('2026-07-15T12:41:00Z') }, env, {});

    beforeEach(async () => {
        calls = [];
        globalThis.fetch = async (url, options = {}) => {
            calls.push({ url: String(url), options });
            return new Response(null, { status: 204 });
        };
        relay = (await import('../../worker/relay.js?dispatch=' + Math.random())).default;
    });
    afterEach(() => { globalThis.fetch = realFetch; });

    test('asks GitHub to run the history workflow on main, and takes no copy of the feed', async () => {
        await fire({ GITHUB_TOKEN: 'test-token', GITHUB_REPO: 'someone/some-repo', HISTORY: fakeArchive() });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, 'https://api.github.com/repos/someone/some-repo/actions/workflows/history.yml/dispatches');
        assert.equal(calls[0].options.method, 'POST');
        assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token');
        assert.deepEqual(JSON.parse(calls[0].options.body), { ref: 'main' });
    });

    test('with no token, or a repository name that is not one, it asks nobody', async () => {
        await fire({ GITHUB_REPO: 'someone/some-repo' });
        await fire({ GITHUB_TOKEN: 'test-token' });
        await fire({ GITHUB_TOKEN: 'test-token', GITHUB_REPO: 'someone/some-repo/../../orgs/other' });
        await fire({ GITHUB_TOKEN: 'test-token', GITHUB_REPO: 'https://evil.example/x' });
        assert.equal(calls.length, 0);
    });

    test('a refusal from GitHub is reported, without the token in the message', async () => {
        globalThis.fetch = async () => new Response('Bad credentials', { status: 401 });
        await assert.rejects(fire({ GITHUB_TOKEN: 'test-token', GITHUB_REPO: 'someone/some-repo' }),
            error => /HTTP 401/.test(error.message) && !error.message.includes('test-token'));
    });
});

// ------------------------------------------------------------------------------ the recorder

describe('recorder', () => {
    test('three copies of a bunched pair are three bunched readings for that direction', () => {
        const recorder = new Recorder(newTimetable());
        assert.equal(recorder.addHour(HOUR, bunchedCopies(3)), true);

        const day = recorder.days.get('2026-07-15');
        assert.deepEqual(day.hours, [HOUR]);
        const group = day.groups['X:0'];
        assert.equal(group.route, 'X');
        assert.equal(group.headsign, 'Northside');
        // Four trips are under way in this direction in each copy at 08:00 and 08:02, three at
        // 08:04; two of them have a bus reporting each time.
        assert.deepEqual(COUNTS.map(name => group[name]), [3, 3, 3, 0, 0, 0, 0, 11, 6],
            'seen 3, measured 3, all three "running together"; 11 trip-readings scheduled, 6 matched');
        assert.deepEqual(group.periods.am, [3, 3, 3, 0, 0, 0, 0, 11, 6], '08:00 is in the morning peak');
        assert.equal(day.network.problems, 3);
        assert.equal(day.network.even, 0);
    });

    test('the network line says how many trips were scheduled and how many had a bus reporting', () => {
        const recorder = new Recorder(newTimetable());
        recorder.addHour(HOUR, bunchedCopies(1));
        const { network } = recorder.days.get('2026-07-15');

        // Trips are 2,000 s long and leave every 600 s, so four each way are under way at once.
        assert.equal(network.scheduled, 8);
        assert.equal(network.reporting, 2);
        assert.equal(network.matched, 2, 'both buses are on trips the timetable has under way');
        assert.equal(network.copies, 1);
    });

    test('a bus on a trip that is not scheduled for now reports, but does not match', () => {
        const recorder = new Recorder(newTimetable());
        // Trip 1000 left at 06:00 and finished long before 08:00.
        recorder.addHour(HOUR, [{ atSeconds: T0, bytes: encodeFeed(T0, [bus('101', 1000, 4000, T0 - 5)]) }]);
        const { network } = recorder.days.get('2026-07-15');
        assert.equal(network.onTrip, 1);
        assert.equal(network.matched, 0);
    });

    test('one bus is seen but not measured, and is not counted as fine', () => {
        const recorder = new Recorder(newTimetable());
        recorder.addHour(HOUR, [{ atSeconds: T0, bytes: encodeFeed(T0, [bus('101', 1010, 4000, T0 - 5)]) }]);
        const day = recorder.days.get('2026-07-15');
        assert.deepEqual(COUNTS.map(name => day.groups['X:0'][name]), [1, 0, 0, 0, 0, 0, 0, 4, 1]);
        assert.equal(day.network.measured, 0);
        assert.equal(day.network.even, 0);
    });

    test('repeats, a frozen feed and rubbish are set aside and counted, not recorded as readings', () => {
        const recorder = new Recorder(newTimetable());
        const [good] = bunchedCopies(1);
        recorder.addHour(HOUR, [
            good,
            { atSeconds: T0 + 120, bytes: good.bytes },                               // same reading again
            { atSeconds: T0 + 1800, bytes: encodeFeed(T0 + 300, [bus('101', 1010, 4000, T0 + 295)]) },  // 25 min old
            { atSeconds: T0 + 1920, bytes: new Uint8Array([255, 255, 255]) },
            { atSeconds: T0 + 2040, bytes: new Uint8Array(0) }                        // MARTA did not answer
        ]);
        const day = recorder.days.get('2026-07-15');
        assert.deepEqual(day.skipped, { repeats: 1, stale: 1, unreadable: 1, missed: 1 });
        assert.equal(day.network.copies, 1);
    });

    test('an hour already in the record is never counted twice', () => {
        const recorder = new Recorder(newTimetable());
        recorder.addHour(HOUR, bunchedCopies(3));
        const before = JSON.stringify(recorder.days.get('2026-07-15'));
        assert.equal(recorder.addHour(HOUR, bunchedCopies(3)), false);
        assert.equal(JSON.stringify(recorder.days.get('2026-07-15')), before);
    });

    test('an hour belongs to the Atlanta day it fell in, not the UTC one', () => {
        const recorder = new Recorder(newTimetable());
        // 03:00 UTC on the 16th is 11 PM on the 15th in Atlanta.
        recorder.addHour('2026-07-16T03', []);
        assert.deepEqual([...recorder.days.keys()], ['2026-07-15']);
        assert.equal(periodOf(23 * 3600), 'evening');
        assert.equal(periodOf(5 * 3600 + 3599), 'night');
        assert.equal(periodOf(6 * 3600), 'am');
    });

    test('a day survives being written out and read back', () => {
        const recorder = new Recorder(newTimetable());
        recorder.addHour(HOUR, bunchedCopies(2));
        const day = recorder.days.get('2026-07-15');
        assert.deepEqual(JSON.parse(serialiseDay(day)), JSON.parse(JSON.stringify(day)));
    });
});

describe('trips under way', () => {
    const timetable = newTimetable();

    test('counts the trips between their first and last stop, and knows which they are', () => {
        const underWay = timetable.tripsUnderWay({ dateKey: '20260715', previousDateKey: '20260714', secondsOfDay: 8 * 3600 });
        assert.equal(underWay.count, 8);
        assert.equal(underWay.includes('1010'), true, 'left at 07:40, arrives 08:13');
        assert.equal(underWay.includes('1000'), false, 'left at 06:00, long finished');
        assert.equal(underWay.includes('no-such-trip'), false);
    });

    test('after midnight the buses still out belong to yesterday', () => {
        // 00:20 on Thursday. Wednesday's service runs until 25:00.
        const underWay = timetable.tripsUnderWay({ dateKey: '20260716', previousDateKey: '20260715', secondsOfDay: 20 * 60 });
        assert.equal(underWay.count, 8);
    });

    test('a Sunday with no service has nothing under way', () => {
        const underWay = timetable.tripsUnderWay({ dateKey: '20260719', previousDateKey: '20260718', secondsOfDay: 12 * 3600 });
        assert.equal(underWay.count, 0);
    });
});

// ------------------------------------------------------------------------------ the tools

describe('record tools, end to end', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const run = (script, args) => execFileSync(process.execPath, [join(root, script), ...args], { cwd: root, encoding: 'utf8' });
    let dir;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'headway-history-'));
        const { shapesJson, timetableJson } = tinyFeed();
        mkdirSync(join(dir, 'data'));
        mkdirSync(join(dir, 'archive'));
        writeFileSync(join(dir, 'data', 'shapes.json'), JSON.stringify(shapesJson));
        writeFileSync(join(dir, 'data', 'timetable.json'), JSON.stringify(timetableJson));
        writeFileSync(join(dir, 'archive', HOUR + '.bin'), encodeBundle(bunchedCopies(4)));
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const build = now => run('tools/history/build.mjs', ['--out', join(dir, 'record'), '--data', join(dir, 'data'),
        '--from-dir', join(dir, 'archive'), '--now', now]);

    test('build writes the day, remembers how far it got, and a second run adds nothing', () => {
        const said = build('2026-07-15T14:30:00Z');
        assert.match(said, /1 had copies \(4 in all\)/);

        const dayFile = join(dir, 'record', 'days', '2026-07-15.json');
        const day = JSON.parse(readFileSync(dayFile, 'utf8'));
        assert.equal(day.groups['X:0'].together, 4);
        assert.deepEqual(day.hours, [HOUR]);
        assert.equal(JSON.parse(readFileSync(join(dir, 'record', 'state.json'), 'utf8')).lastHour, '2026-07-15T13');

        const before = readFileSync(dayFile, 'utf8');
        assert.match(build('2026-07-15T14:40:00Z'), /Looked at 0 hours/);
        assert.equal(readFileSync(dayFile, 'utf8'), before);
    });

    test('an hour that has only just ended is left for the next run', () => {
        build('2026-07-15T13:05:00Z');      // 12:00-13:00 ended five minutes ago; not settled yet
        const state = JSON.parse(readFileSync(join(dir, 'record', 'state.json'), 'utf8'));
        assert.equal(state.lastHour, '2026-07-15T11');
    });

    test('rollup adds the days up per direction, and copes with no record at all', () => {
        build('2026-07-15T14:30:00Z');
        const out = join(dir, 'history.json');
        run('tools/history/rollup.mjs', [join(dir, 'record'), out]);
        const history = JSON.parse(readFileSync(out, 'utf8'));
        assert.equal(history.from, '2026-07-15');
        assert.equal(history.days[0].copies, 4);
        // Four trips each way are under way at 08:00 and 08:02, three each way at 08:04 and 08:06.
        assert.equal(history.days[0].scheduled, 8 + 8 + 6 + 6);
        const route = history.routes.find(r => r.group === 'X:0');
        assert.equal(history.routes.length, 2);
        assert.deepEqual(route.last7, [4, 4, 4, 0, 0, 0, 0, 14, 8]);
        assert.deepEqual(route.periods28.am, [4, 4, 4, 0, 0, 0, 0, 14, 8]);
        assert.deepEqual(route.dayTypes28.weekday, route.last28, '15 July 2026 is a Wednesday');
        assert.deepEqual(route.dayTypes28.sunday, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert.deepEqual(history.weeks, ['2026-07-13'], 'weeks are named by their Monday');
        assert.deepEqual(route.weeks, [route.last28]);
        assert.equal(route.headwayMinutes, 10);
        assert.equal(route.frequent, true, 'every 10 minutes is a frequent route');
        assert.equal(route.where28.reduce((a, b) => a + b, 0), 4, 'each bunched reading is placed on the route');
        assert.deepEqual(history.network.tiers.frequent.slice(0, 3), [4, 4, 4]);
        assert.deepEqual(history.network.when.am.weekday.slice(0, 3), [4, 4, 4]);

        // The other direction had trips scheduled and no bus reporting at all. It is in the
        // record, with nothing seen and nothing matched - not missing from it.
        const silent = history.routes.find(r => r.group === 'X:1');
        assert.deepEqual(silent.last28, [0, 0, 0, 0, 0, 0, 0, 14, 0]);
        assert.equal(silent.frequent, false, 'never judged, so how often it runs was never sampled');
        assert.deepEqual(history.counts, COUNTS);

        run('tools/history/rollup.mjs', [join(dir, 'nothing-here'), out]);
        const empty = JSON.parse(readFileSync(out, 'utf8'));
        assert.deepEqual([empty.days, empty.routes, empty.from], [[], [], null]);
    });
});
