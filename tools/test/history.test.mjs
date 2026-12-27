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
import { decodeCancelledTrips, trimTripUpdates } from '../../site/core/protobuf.js';
import {
    Recorder, serialiseDay, serviceDayStartMs, periodOf, packIds, unpackIds, COUNTS, METHOD, WATCHED_COPIES
} from '../history/record.mjs';
import { encodeFeed, encodeTripUpdates, tinyFeed, latAt, BASE_LON, edt } from './helpers.mjs';

// 08:00 on Wednesday 15 July 2026 in Atlanta, which is 12:00 UTC.
const T0 = edt('2026-07-15T08:00:00');
const HOUR = '2026-07-15T12';

/** The last six counts of a direction none of whose trips could be counted. */
const NO_TRIPS = [0, 0, 0, 0, 0, 0];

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

    test('a batch that begins a few minutes late is filed under the times it was really taken', async () => {
        now = Date.parse('2026-07-15T12:11:30Z');
        await tick(Date.parse('2026-07-15T12:10:00Z'));
        const copies = stored('b/2026-07-15T12/10');
        assert.deepEqual(copies.map(c => new Date(c.atSeconds * 1000).toISOString().slice(11, 19)),
            ['12:11:30', '12:13:30', '12:15:30', '12:17:30', '12:19:30']);
    });

    test('a late batch stops when the next one is due, so the two never take the same minutes', async () => {
        // What happened on 2 December 2026: the 15:50 firing arrived at 15:57 and ran on to 16:05.
        const times = key => stored(key).map(c => new Date(c.atSeconds * 1000).toISOString().slice(11, 16));
        now = Date.parse('2026-07-15T12:57:05Z');
        await tick(Date.parse('2026-07-15T12:50:00Z'));
        assert.equal(upstream, 2, 'MARTA is asked only for the copies that fit');
        assert.deepEqual(times('b/2026-07-15T12/50'), ['12:57', '12:59'], 'nothing taken after the hour is filed in it');

        now = Date.parse('2026-07-15T13:00:05Z');
        await tick(Date.parse('2026-07-15T13:00:00Z'));
        assert.deepEqual(times('b/2026-07-15T13/00'), ['13:00', '13:02', '13:04', '13:06', '13:08']);

        // A copy that would fall exactly when the next batch is due is the next batch's to take.
        now = Date.parse('2026-07-15T13:12:00Z');
        await tick(Date.parse('2026-07-15T13:10:00Z'));
        assert.deepEqual(times('b/2026-07-15T13/10'), ['13:12', '13:14', '13:16', '13:18']);
    });

    test('a batch that begins a whole batch late is not filed: its copies belong to the next one', async () => {
        // What happened on 30 November 2026: the 23:10 firing arrived at 00:00.
        now = Date.parse('2026-07-15T13:00:05Z');
        await tick(Date.parse('2026-07-15T12:10:05Z'));
        assert.equal(upstream, 0, 'MARTA is not asked');
        assert.equal(archive.calls.put, 0, 'and nothing is filed under 12:10');

        await tick(Date.parse('2026-07-15T13:00:05Z'));
        assert.deepEqual([...archive.store.keys()], ['b/2026-07-15T13/00'], 'the batch that was due then is');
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

describe('relay keeping the list of cancelled trips', () => {
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    const due = Date.parse('2026-07-15T12:05:00Z');
    let now, asked, answer, archive, env, relay, edge;
    const fire = at => relay.scheduled({ cron: '5,15,25,35,45,55 * * * *', scheduledTime: at }, env, {});
    const get = async path => {
        const waiting = [];
        const response = await relay.fetch(new Request('https://relay.test' + path), env, { waitUntil: p => waiting.push(p) });
        await Promise.all(waiting);
        return response;
    };
    const feed = encodeTripUpdates(due / 1000 - 9, [
        { tripId: '1012', date: '20260715', cancelled: true }, { tripId: '1013', date: '20260715' }]);

    beforeEach(async () => {
        now = due + 1500;
        asked = [];
        answer = () => new Response(feed);
        archive = fakeArchive();
        edge = new Map();
        env = { ALLOWED_ORIGINS: '*', HISTORY: archive, ARCHIVE_RETRY_MS: 0, ARCHIVE_EVERY_MS: 0 };
        Date.now = () => now;
        globalThis.caches = { default: {
            match: async request => edge.get(request.url)?.clone(),
            put: async (request, response) => { edge.set(request.url, response); } } };
        globalThis.fetch = async url => { asked.push(String(url)); return answer(); };
        relay = (await import('../../worker/relay.js?lists=' + Math.random())).default;
    });
    afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; delete globalThis.caches; });

    test('files it in one write, without the predictions, and takes no copy of the vehicle feed', async () => {
        await fire(due);
        assert.equal(asked.length, 1);
        assert.match(asked[0], /tripupdates\.pb$/);
        assert.deepEqual([...archive.store.keys()], ['t/2026-07-15T12/05']);
        const held = archive.store.get('t/2026-07-15T12/05');
        assert.equal(held.options.expirationTtl, 21 * 86400);
        const [list] = decodeBundle(held.value);
        assert.equal(list.atSeconds, Math.floor(now / 1000));
        assert.ok(list.bytes.length < feed.length / 5);
        assert.deepEqual(decodeCancelledTrips(list.bytes).cancelled, [{ tripId: '1012', startDate: '20260715' }]);
    });

    test('its schedule is one the relay is given, and is not the one that takes the copies', () => {
        const config = readFileSync(new URL('../../worker/wrangler.toml', import.meta.url), 'utf8');
        const code = readFileSync(new URL('../../worker/relay.js', import.meta.url), 'utf8');
        const crons = JSON.parse(/^crons = (\[.*\])/m.exec(config)[1]);
        for (const name of ['CANCELLATIONS_CRON', 'RECORD_CRON']) {
            assert.ok(crons.includes(new RegExp('const ' + name + " = '([^']+)'").exec(code)[1]), name);
        }
        assert.equal(crons.length, 3);
    });

    test('no answer, or an answer that is not a feed, files nothing: it would read as "none cancelled"', async () => {
        for (const bad of [() => new Response('down', { status: 503 }), () => new Response('<html>Sorry</html>'), () => new Response('')]) {
            answer = bad;
            await fire(due);
        }
        assert.equal(archive.calls.put, 0);
        now = due + 10 * 60_000;
        answer = () => new Response(feed);
        await fire(due);
        assert.equal(archive.calls.put, 0, 'nor does a firing a whole turn late');
    });

    test('an hour of lists comes back as one bundle, without spending a listing of the archive', async () => {
        for (const minute of [5, 25, 55]) { now = due + (minute - 5) * 60_000 + 1000; await fire(due + (minute - 5) * 60_000); }
        now = Date.parse('2026-07-15T14:30:00Z');
        const response = await get('/archive/trips/' + HOUR);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('Cache-Control'), /max-age=86400/);
        const lists = decodeBundle(new Uint8Array(await response.arrayBuffer()));
        assert.deepEqual(lists.map(list => new Date(list.atSeconds * 1000).toISOString().slice(11, 16)), ['12:05', '12:25', '12:55']);
        assert.equal(archive.calls.list, 0);
        assert.equal((await get('/archive/trips/2026-07-15T11')).status, 404);
        assert.equal((await get('/archive/' + HOUR)).status, 404, 'the lists are not mistaken for copies of the vehicle feed');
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
        assert.deepEqual(COUNTS.map(name => group[name]), [3, 3, 3, 0, 0, 0, 0, 11, 6, ...NO_TRIPS],
            'seen 3, measured 3, all three "running together"; 11 trip-readings scheduled, 6 matched');
        assert.deepEqual(group.periods.am, [3, 3, 3, 0, 0, 0, 0, 11, 6, ...NO_TRIPS], '08:00 is in the morning peak');
        assert.equal(day.method, METHOD);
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
        assert.deepEqual(COUNTS.map(name => day.groups['X:0'][name]), [1, 0, 0, 0, 0, 0, 0, 4, 1, ...NO_TRIPS]);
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
        recorder.addHour(HOUR, bunchedCopies(WATCHED_COPIES));
        const day = recorder.days.get('2026-07-15');
        assert.deepEqual(JSON.parse(serialiseDay(day)), JSON.parse(JSON.stringify(day)));
        assert.deepEqual([...unpackIds(day.seenTrips[HOUR])].sort(), ['1010', '1011']);
    });

    test('a copy that would not be counted is not shown to the engine beforehand either', () => {
        // Filed under ten to eight, but MARTA's own time on it is half past eight: one of the
        // batches the relay once filed fifty minutes early. Shown to the engine, it would make
        // every copy up to 08:30 look like a reading already taken.
        const mislabelled = { atSeconds: T0 - 600, bytes: encodeFeed(T0 + 1800, [bus('101', 1013, 4000, T0 + 1795)]) };
        const recorder = new Recorder(newTimetable());
        recorder.warmUp([mislabelled]);
        recorder.addHour(HOUR, bunchedCopies(3));
        const day = recorder.days.get('2026-07-15');
        assert.equal(day.network.copies, 3);
        assert.equal(day.skipped.repeats, 0);
    });

    test('a run that starts cold is shown the copies before, so a parked bus is not a bunch', () => {
        // 'old' is listed under the 06:00 trip, which finished ninety minutes ago, and has not
        // moved. The other two are 3,000 m apart, exactly as scheduled.
        const copyAt = t => ({
            atSeconds: t,
            bytes: encodeFeed(t, [bus('old', 1000, 4000, t - 5),
                bus('behind', 1011, 4200 + (t - T0) * 5, t - 5), bus('ahead', 1010, 7200 + (t - T0) * 5, t - 5)])
        });
        const cold = new Recorder(newTimetable());
        cold.addHour(HOUR, [copyAt(T0)]);
        assert.equal(cold.days.get('2026-07-15').groups['X:0'].together, 1, 'nothing to judge it against: it counts');

        const warm = new Recorder(newTimetable());
        warm.warmUp([copyAt(T0 - 240), copyAt(T0 - 120)]);
        warm.addHour(HOUR, [copyAt(T0)]);
        const group = warm.days.get('2026-07-15').groups['X:0'];
        assert.deepEqual([group.together, group.even], [0, 1]);
        assert.equal(warm.days.get('2026-07-15').network.copies, 1, 'the copies shown first are not counted');
        assert.equal(warm.days.get('2026-07-15').network.setAside, 1);
        assert.equal(warm.days.get('2026-07-15').network.running, 2);
    });
});

describe('scheduled trips, one by one', () => {
    // Northbound trips leave every ten minutes and take 33 minutes 20 seconds: trip 1012 at
    // 08:00, 1015 at 08:30, 1018 at 09:00. Three hours are recorded, 08:00 to 11:00.
    const HOURS = ['2026-07-15T12', '2026-07-15T13', '2026-07-15T14'];

    /** An hour properly watched: twelve copies, five minutes apart, each with one bus on `tripId`. */
    const watched = (from, tripId) => Array.from({ length: 12 }, (_, i) => {
        const t = from + i * 300;
        return { atSeconds: t, bytes: encodeFeed(t, [bus('101', tripId, 2000 + i * 500, t - 5)]) };
    });

    /** 08:00 to 11:00 on the 15th, or the same hours `day` days later. */
    function threeHours(recorder, { day = 0, trips = [1010, 1015, 1018], middle = null } = {}) {
        const t = T0 + day * 86400;
        const hours = HOURS.map(hour => hour.replace('-15T', '-' + (15 + day) + 'T'));
        recorder.addHour(hours[0], watched(t, trips[0]));
        recorder.addHour(hours[1], middle || watched(t + 3600, trips[1]));       // from 09:00: the 08:30 trip
        recorder.addHour(hours[2], watched(t + 7200, trips[2]));                 // from 10:00: still on the 09:00 trip
        return hours;
    }

    test('a trip is counted once its whole run is in the record, and seen if any bus ever reported it', () => {
        const recorder = new Recorder(newTimetable());
        threeHours(recorder);
        const day = recorder.days.get('2026-07-15');

        // Due to finish between 08:00 and 09:00 and to start no earlier than 08:00: the 08:00,
        // 08:10 and 08:20. Due to finish between 09:00 and 10:00: the six from 08:30 to 09:20.
        // The hour from 10:00 is not counted yet - a late bus may still turn up in the next.
        assert.deepEqual(day.tripHours, HOURS.slice(0, 2));
        const north = day.groups['X:0'];
        assert.equal(north.tripsDue, 9);
        assert.equal(north.tripsSeen, 2, 'the 08:30, seen while it ran, and the 09:00, seen only after it was due in');
        // By the middle of its run: the five that leave from 08:00 to 08:40 are in the morning
        // peak, and the 08:50, whose middle is 09:06, is not. By start it would be 6 and 3.
        assert.deepEqual([north.periods.am[9], north.periods.midday[9]], [5, 4]);
        assert.deepEqual([north.periods.am[10], north.periods.midday[10]], [1, 1]);
        assert.deepEqual([day.groups['X:1'].tripsDue, day.groups['X:1'].tripsSeen], [9, 0]);
        assert.deepEqual([day.network.tripsDue, day.network.tripsSeen], [18, 2]);
    });

    test('the 07:40 trip, seen at 08:00, is not counted: the record did not cover its start', () => {
        const recorder = new Recorder(newTimetable());
        threeHours(recorder);
        const day = recorder.days.get('2026-07-15');
        assert.ok(unpackIds(day.seenTrips[HOURS[0]]).has('1010'), 'it was seen');
        assert.equal(day.groups['X:0'].tripsSeen, 2, 'and is not among the trips counted');
    });

    test('yesterday\'s sighting does not vouch for today\'s trip of the same number', () => {
        const recorder = new Recorder(newTimetable());
        threeHours(recorder);
        // Thursday, the same three hours, and the only bus out is on a trip that is not due.
        threeHours(recorder, { day: 1, trips: [1010, 1010, 1010] });
        const thursday = recorder.days.get('2026-07-16');
        assert.deepEqual([thursday.groups['X:0'].tripsDue, thursday.groups['X:0'].tripsSeen], [9, 0]);
    });

    test('an hour with a hole where its copies should be is not held against the feed', () => {
        // The middle hour has three copies where there should be thirty: MARTA was not answering.
        // No trip that ran through it is counted, for or against.
        const recorder = new Recorder(newTimetable());
        const hours = threeHours(recorder, { middle: watched(T0 + 3600, 1015).slice(0, 3) });
        const day = recorder.days.get('2026-07-15');
        assert.deepEqual(day.hours, hours, 'the hour is in the record, and its readings count');
        assert.equal(day.seenTrips[hours[1]], undefined, 'but it was not watched closely enough to say a trip was not there');
        assert.equal(day.network.tripsDue, 0);
        assert.equal(day.groups['X:0'].tripsDue, 0);
    });

    test('an hour is only ever counted once, however the hours arrive', () => {
        const recorder = new Recorder(newTimetable());
        threeHours(recorder);
        const before = JSON.stringify(recorder.days.get('2026-07-15'));
        recorder.settleTrips(HOURS[0]);
        recorder.settleTrips(HOURS[1]);
        recorder.settleTrips('2026-07-15T09');          // never recorded
        assert.equal(JSON.stringify(recorder.days.get('2026-07-15')), before);
    });

    test('a day counted an older way is neither added to nor given trip counts', () => {
        // Tuesday was counted by an earlier method and could not be counted again. Wednesday's
        // first hour would otherwise settle Tuesday's last.
        const tuesday = { v: 1, date: '2026-07-14', minutesPerCopy: 2, hours: ['2026-07-15T02', '2026-07-15T03'],
            skipped: {}, network: { copies: 60 }, periods: {}, groups: {} };
        const recorder = new Recorder(newTimetable(), new Map([['2026-07-14', tuesday]]));
        const before = JSON.stringify(tuesday);
        const midnight = T0 - 8 * 3600;
        recorder.addHour('2026-07-15T04', watched(midnight, 1110));
        recorder.addHour('2026-07-15T05', watched(midnight + 3600, 1110));
        assert.equal(recorder.addHour('2026-07-15T01', watched(midnight - 3 * 3600, 1100)), false, 'an hour of Tuesday\'s is refused');
        assert.equal(JSON.stringify(tuesday), before);
        assert.ok(!recorder.touched.has('2026-07-14'));
        // Due in between midnight and 1 AM: the six that left from 23:30 to 00:20, each way.
        // Only the three that left after midnight are counted. The hour the others started in
        // is Tuesday's, and was not watched by this method.
        assert.equal(recorder.days.get('2026-07-15').network.tripsDue, 6);
    });

    test('a service day is counted from twelve hours before noon, which is not always midnight', () => {
        assert.equal(new Date(serviceDayStartMs('20260715')).toISOString(), '2026-07-15T04:00:00.000Z', 'midnight, daylight time');
        assert.equal(new Date(serviceDayStartMs('20261102')).toISOString(), '2026-11-02T05:00:00.000Z', 'midnight, standard time');
        // The clocks go back at 2 AM on 1 November 2026. Noon is 17:00 UTC, so the day's times
        // count from 05:00 UTC, an hour after the wall clock's midnight: "01:30:00" in the
        // timetable is the second 1:30 AM, once, and not both.
        assert.equal(new Date(serviceDayStartMs('20261101')).toISOString(), '2026-11-01T05:00:00.000Z');
        // And forward at 2 AM on 14 March 2027: counted from 11 PM the evening before.
        assert.equal(new Date(serviceDayStartMs('20270314')).toISOString(), '2027-03-14T04:00:00.000Z');
    });

    test('trip ids are written compactly and read back exactly', () => {
        assert.deepEqual(packIds(new Set(['11715033', '11715026', '11715035'])), [11715026, 7, 2]);
        assert.deepEqual([...unpackIds([11715026, 7, 2])], ['11715026', '11715033', '11715035']);
        assert.deepEqual(packIds(['B-7', '0042', '12']), ['0042', '12', 'B-7'], 'anything not a plain number is kept as it is');
        assert.deepEqual([...unpackIds(['0042', '12', 'B-7'])], ['0042', '12', 'B-7']);
        assert.deepEqual([...unpackIds(undefined)], []);
        assert.deepEqual(packIds(new Set()), []);
    });
});

describe('what became of the trips', () => {
    // The same three hours as above, plus the hour before: 07:00 to 11:00.
    const HOURS = ['2026-07-15T11', '2026-07-15T12', '2026-07-15T13', '2026-07-15T14'];
    const copiesFrom = (from, tripId) => Array.from({ length: 12 }, (_, i) => {
        const t = from + i * 300;
        return { atSeconds: t, bytes: encodeFeed(t, [bus('101', tripId, 2000 + i * 500, t - 5)]) };
    });
    /** Six lists in the hour from `from`, each naming `cancelled`: [tripId, date] pairs. */
    const listsFrom = (from, cancelled, count = 6) => Array.from({ length: count }, (_, i) => {
        const t = from + 300 + i * 600;
        return { atSeconds: t, bytes: trimTripUpdates(encodeTripUpdates(t - 10, [
            { tripId: '9999', date: '20260715' }, ...cancelled.map(([tripId, date]) => ({ tripId: String(tripId), date, cancelled: true }))])) };
    });
    const four = (recorder, cancelledIn, seen = [1005, 1010, 1015, 1018]) => HOURS.forEach((hour, i) => {
        const from = T0 - 3600 + i * 3600;
        recorder.addHour(hour, copiesFrom(from, seen[i]), cancelledIn[i] && listsFrom(from, ...cancelledIn[i]));
    });
    const today = recorder => recorder.days.get('2026-07-15');
    const fates = counts => ['checked', 'checkedSeen', 'cancelled', 'cancelledSeen'].map(name => counts[name]);

    test('each is seen, cancelled or neither, and a bus seen wins over the list', () => {
        // 1012 leaves at 08:00, 1015 at 08:30. A trip is off the list once it was due to leave.
        const recorder = new Recorder(newTimetable());
        four(recorder, [[[[1012, '20260715']]], [[[1015, '20260715']]], [[]], [[]]]);
        const north = today(recorder).groups['X:0'];
        // Checked: those that start from 08:00 (the first hour with a list in the hour before) and
        // are due in by 10:00. That is 08:00 to 09:20: nine.
        assert.deepEqual(fates(north), [9, 2, 1, 1]);
        assert.deepEqual(fates(today(recorder).network), [18, 2, 1, 1], 'nine more the other way, none seen or cancelled');
        assert.deepEqual(COUNTS.slice(11).map((name, i) => north.periods.am[11 + i] + north.periods.midday[11 + i]), [9, 2, 1, 1]);
        assert.ok(north.tripsDue > 9, 'trips the lists do not cover are still due, and are not called checked');
    });

    test('a list from another day says nothing about today\'s trip of the same number', () => {
        const recorder = new Recorder(newTimetable());
        four(recorder, [[[[1012, '20260716']]], [[[1013, '20260716']]], [[]], [[]]]);
        assert.deepEqual(fates(today(recorder).groups['X:0']), [9, 2, 0, 0]);
    });

    test('with no lists, too few, or lists from a feed standing still, nothing is checked', () => {
        const none = new Recorder(newTimetable());
        four(none, []);
        assert.equal(today(none).network.checked, 0);
        assert.ok(today(none).network.tripsDue > 0);
        assert.equal(today(none).cancelledTrips, undefined, 'and the day\'s file is as it always was');
        assert.doesNotMatch(serialiseDay(today(none)), /cancelledTrips/);

        const few = new Recorder(newTimetable());
        four(few, [[[], 6], [[], 2], [[], 2], [[], 2]]);
        assert.equal(today(few).network.checked, 0);

        const stuck = new Recorder(newTimetable());
        const old = listsFrom(T0 - 7200, [[1012, '20260715']]);
        HOURS.forEach((hour, i) => stuck.addHour(hour, copiesFrom(T0 - 3600 + i * 3600, 1005),
            old.map((list, n) => ({ ...list, atSeconds: T0 - 3600 + i * 3600 + 300 + n * 600 }))));
        assert.equal(today(stuck).network.checked, 0);
    });

    test('a trip that leaves after midnight is found under the calendar date the feed gives it', () => {
        // Wednesday's 00:20 is "24:20" in the timetable: trip 1110. The feed dates it the 16th.
        const recorder = new Recorder(newTimetable());
        const from = T0 + 15 * 3600;                // 23:00 on the 15th
        ['2026-07-16T03', '2026-07-16T04', '2026-07-16T05', '2026-07-16T06'].forEach((hour, i) =>
            recorder.addHour(hour, copiesFrom(from + i * 3600, 1000), listsFrom(from + i * 3600, i < 2 ? [[1110, '20260716']] : [])));
        const north = recorder.days.get('2026-07-16').groups['X:0'];
        assert.equal(north.cancelled, 1);
    });

    test('a day with cancellations survives being written out and read back', () => {
        const recorder = new Recorder(newTimetable());
        four(recorder, [[[[1012, '20260715'], [1014, '20260715']]], [[]], [[]], [[]]]);
        const text = serialiseDay(today(recorder));
        assert.deepEqual(JSON.parse(text), today(recorder));
        assert.match(text, /"2026-07-15T11": \{"20260715":\[1012,2\]\}/, 'one hour to a line');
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

    /** The record as an earlier version left it: no method, and numbers nobody would trust. */
    const oldDay = (date, hours) => ({ v: 1, date, minutesPerCopy: 2, hours, skipped: {}, network: { copies: 99 },
        periods: {}, groups: { 'X:0': { route: 'X', direction: 0, headsign: 'Northside', together: 99, periods: {} } } });
    const dayFile = date => join(dir, 'record', 'days', date + '.json');
    const lastHour = () => JSON.parse(readFileSync(join(dir, 'record', 'state.json'), 'utf8')).lastHour;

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

    test('build reads the lists of cancelled trips kept beside the copies, and the rollup adds them up', () => {
        mkdirSync(join(dir, 'archive', 'trips'));
        for (let i = 0; i < 4; i++) {
            const from = T0 - 3600 + i * 3600;
            const hour = new Date(from * 1000).toISOString().slice(0, 13);
            const every = (step, make) => Array.from({ length: 3600 / step }, (_, n) => ({ atSeconds: from + n * step, bytes: make(from + n * step) }));
            writeFileSync(join(dir, 'archive', hour + '.bin'), encodeBundle(every(300, t => encodeFeed(t, [bus('101', 1015, 4000, t - 5)]))));
            // The third hour's file is damaged: it costs that hour its cancellations and nothing else.
            writeFileSync(join(dir, 'archive', 'trips', hour + '.bin'), i === 3 ? 'rubbish' : encodeBundle(every(600, t =>
                encodeTripUpdates(t, [{ tripId: '1013', date: '20260715', cancelled: true }]))));
        }
        const said = build('2026-07-15T16:30:00Z');
        assert.match(said, /4 had copies \(48 in all\) and 18 lists of cancelled trips/);

        const out = join(dir, 'history.json');
        run('tools/history/rollup.mjs', [join(dir, 'record'), out]);
        const history = JSON.parse(readFileSync(out, 'utf8'));
        assert.deepEqual(history.counts.slice(-4), ['checked', 'checkedSeen', 'cancelled', 'cancelledSeen']);
        assert.deepEqual(history.routes.find(r => r.group === 'X:0').last28.slice(-4), [9, 1, 1, 0]);
        assert.deepEqual([history.days[0].checked, history.days[0].cancelled], [18, 1]);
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
        assert.deepEqual(route.last7, [4, 4, 4, 0, 0, 0, 0, 14, 8, ...NO_TRIPS]);
        assert.deepEqual(route.periods28.am, [4, 4, 4, 0, 0, 0, 0, 14, 8, ...NO_TRIPS]);
        assert.deepEqual(route.dayTypes28.weekday, route.last28, '15 July 2026 is a Wednesday');
        assert.deepEqual(route.dayTypes28.sunday, COUNTS.map(() => 0));
        assert.equal(history.method, METHOD);
        assert.deepEqual(history.olderMethod, []);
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
        assert.deepEqual(silent.last28, [0, 0, 0, 0, 0, 0, 0, 14, 0, ...NO_TRIPS]);
        assert.equal(silent.frequent, false, 'never judged, so how often it runs was never sampled');
        assert.deepEqual(history.counts, COUNTS);

        run('tools/history/rollup.mjs', [join(dir, 'nothing-here'), out]);
        const empty = JSON.parse(readFileSync(out, 'utf8'));
        assert.deepEqual([empty.days, empty.routes, empty.from], [[], [], null]);
    });

    test('a day counted the old way is counted again while its copies can still be had', () => {
        // The record as an earlier version left it: no method, and numbers nobody would trust.
        mkdirSync(join(dir, 'record', 'days'), { recursive: true });
        const old = { v: 1, date: '2026-07-15', minutesPerCopy: 2, hours: [HOUR], skipped: {}, network: { copies: 99 },
            periods: {}, groups: { 'X:0': { route: 'X', direction: 0, headsign: 'Northside', together: 99, periods: {} } } };
        writeFileSync(join(dir, 'record', 'days', '2026-07-15.json'), JSON.stringify(old));
        writeFileSync(join(dir, 'record', 'state.json'), JSON.stringify({ v: 1, lastHour: '2026-07-15T13' }));

        assert.match(build('2026-07-15T14:30:00Z'), /Counting again, by method \d+: 2026-07-15\./);
        const day = JSON.parse(readFileSync(join(dir, 'record', 'days', '2026-07-15.json'), 'utf8'));
        assert.equal(day.method, METHOD);
        assert.equal(day.groups['X:0'].together, 4);
        assert.equal(day.network.copies, 4);
        assert.equal(JSON.parse(readFileSync(join(dir, 'record', 'state.json'), 'utf8')).lastHour, '2026-07-15T13');
    });

    test('the record comes out the same in two runs as in one', () => {
        // A second hour of copies: the same two buses an hour later, on the trips of that hour.
        const later = Array.from({ length: 12 }, (_, i) => {
            const t = T0 + 3600 + i * 300;
            return { atSeconds: t, bytes: encodeFeed(t, [bus('101', 1016, 2000 + i * 500, t - 5), bus('102', 1017, 2300 + i * 500, t - 8)]) };
        });
        writeFileSync(join(dir, 'archive', '2026-07-15T13.bin'), encodeBundle(later));

        build('2026-07-15T15:30:00Z');
        const inOne = readFileSync(dayFile('2026-07-15'), 'utf8');
        rmSync(join(dir, 'record'), { recursive: true });

        build('2026-07-15T14:05:00Z');      // the hour from 13:00 has not settled yet
        assert.deepEqual(JSON.parse(readFileSync(dayFile('2026-07-15'), 'utf8')).hours, [HOUR]);
        build('2026-07-15T15:30:00Z');
        assert.equal(readFileSync(dayFile('2026-07-15'), 'utf8'), inOne);
    });

    test('if the relay cannot be reached, the old count stays until the new one can be made', () => {
        mkdirSync(join(dir, 'record', 'days'), { recursive: true });
        const old = oldDay('2026-07-15', [HOUR]);
        writeFileSync(dayFile('2026-07-15'), JSON.stringify(old));
        writeFileSync(join(dir, 'record', 'state.json'), JSON.stringify({ v: 1, lastHour: '2026-07-15T13' }));

        // Nothing is listening there.
        const said = run('tools/history/build.mjs', ['--out', join(dir, 'record'), '--data', join(dir, 'data'),
            '--relay', 'http://127.0.0.1:9', '--retry-ms', '1', '--now', '2026-07-15T14:30:00Z']);
        assert.match(said, /Counting again/);
        assert.match(said, /Looked at 0 hours/);
        assert.deepEqual(JSON.parse(readFileSync(dayFile('2026-07-15'), 'utf8')), old, 'the old file is still there, untouched');
        assert.equal(lastHour(), '2026-07-15T11', 'and the record knows it has to go back to noon');

        build('2026-07-15T14:30:00Z');
        assert.equal(JSON.parse(readFileSync(dayFile('2026-07-15'), 'utf8')).groups['X:0'].together, 4);
        assert.equal(lastHour(), '2026-07-15T13');
    });

    test('a day whose copies have gone by the time it is counted again is dropped, once', () => {
        mkdirSync(join(dir, 'record', 'days'), { recursive: true });
        writeFileSync(dayFile('2026-07-14'), JSON.stringify(oldDay('2026-07-14', ['2026-07-14T12'])));
        writeFileSync(join(dir, 'record', 'state.json'), JSON.stringify({ v: 1, lastHour: '2026-07-15T11' }));

        assert.match(build('2026-07-15T14:30:00Z'), /Counting again, by method \d+: 2026-07-14\./);
        assert.throws(() => readFileSync(dayFile('2026-07-14')), /ENOENT/);
        assert.doesNotMatch(build('2026-07-15T15:30:00Z'), /Counting again/);
    });

    test('an old day that is kept is not touched by the day after it being counted again', () => {
        // The 25th began before the relay's oldest copies, so it stays as it was. The 26th began
        // after, so it is counted again - and its first hour comes straight after the 25th's last.
        mkdirSync(join(dir, 'record', 'days'), { recursive: true });
        const kept = oldDay('2026-06-25', ['2026-06-25T12', '2026-06-26T03']);
        writeFileSync(dayFile('2026-06-25'), JSON.stringify(kept));
        writeFileSync(dayFile('2026-06-26'), JSON.stringify(oldDay('2026-06-26', ['2026-06-26T04'])));
        const t = Date.parse('2026-06-26T04:00:00Z') / 1000;
        writeFileSync(join(dir, 'archive', '2026-06-26T04.bin'),
            encodeBundle([{ atSeconds: t, bytes: encodeFeed(t, [bus('101', 1110, 4000, t - 5)]) }]));

        assert.match(build('2026-07-15T14:30:00Z'), /Counting again, by method \d+: 2026-06-26\./);
        assert.deepEqual(JSON.parse(readFileSync(dayFile('2026-06-25'), 'utf8')), kept);
        const again = JSON.parse(readFileSync(dayFile('2026-06-26'), 'utf8'));
        assert.deepEqual([again.method, again.network.copies], [METHOD, 1]);
    });

    /** One copy at the top of `hour`, with the record standing two hours before it. */
    const oneCopyAt = hour => {
        const t = Date.parse(hour + ':00:00Z') / 1000;
        writeFileSync(join(dir, 'archive', hour + '.bin'),
            encodeBundle([{ atSeconds: t, bytes: encodeFeed(t, [bus('101', 1010, 4000, t - 5)]) }]));
        mkdirSync(join(dir, 'record'), { recursive: true });
        const before = new Date(t * 1000 - 2 * 3_600_000).toISOString().slice(0, 13);
        writeFileSync(join(dir, 'record', 'state.json'), JSON.stringify({ v: 1, lastHour: before }));
    };

    test('an hour after the timetable ran out waits for the next one as long as its copies are kept', () => {
        // The invented timetable ends on 31 December 2026.
        oneCopyAt('2027-01-05T12');

        assert.match(build('2027-01-05T14:30:00Z'), /Looked at 1 hours; 0 had copies/);
        assert.equal(lastHour(), '2027-01-05T11', 'it stops at the hour it cannot judge and leaves it for later');

        // MARTA is two weeks late with the new timetable. The hour is still waiting for it.
        assert.match(build('2027-01-19T14:30:00Z'), /Looked at 0 hours; .* 0 fell outside the timetable/);
        assert.equal(lastHour(), '2027-01-05T11');

        // A day before the relay lets the copies go, there is nothing left to wait for.
        assert.match(build('2027-01-25T14:30:00Z'), /1 fell outside the timetable/);
        assert.equal(lastHour(), '2027-01-25T13');
    });

    test('an hour waiting for the next timetable is counted when it comes, however long that took', () => {
        oneCopyAt('2027-01-05T12');
        build('2027-01-19T14:30:00Z');
        assert.equal(lastHour(), '2027-01-05T11');

        // The new timetable: the same service, published for the year that follows.
        const { timetableJson } = tinyFeed();
        timetableJson.validFrom = '20270101';
        timetableJson.validTo = '20271231';
        timetableJson.calendar.weekly = timetableJson.calendar.weekly.map(([id, mask]) => [id, mask, '20270101', '20271231']);
        writeFileSync(join(dir, 'data', 'timetable.json'), JSON.stringify(timetableJson));

        assert.match(build('2027-01-19T14:30:00Z'), /1 had copies \(1 in all\) and 0 lists of cancelled trips, 0 fell outside the timetable/);
        assert.deepEqual(JSON.parse(readFileSync(dayFile('2027-01-05'), 'utf8')).hours, ['2027-01-05T12']);
    });

    test('an hour from before the timetable began waits only a few days: no later timetable will cover it', () => {
        // The invented timetable begins on 1 June 2026.
        oneCopyAt('2026-05-20T12');

        assert.match(build('2026-05-20T14:30:00Z'), /Looked at 1 hours; 0 had copies/);
        assert.equal(lastHour(), '2026-05-20T11');

        assert.match(build('2026-05-24T14:30:00Z'), /1 fell outside the timetable/);
        assert.equal(lastHour(), '2026-05-24T13');
    });

    test('one too old to count again is kept as it was, published, and left out of every total', () => {
        mkdirSync(join(dir, 'record', 'days'), { recursive: true });
        const old = { v: 1, date: '2026-06-10', minutesPerCopy: 2, hours: ['2026-06-10T12'], skipped: {},
            network: { copies: 30, measured: 10, even: 10 }, periods: {},
            groups: { 'X:0': { route: 'X', direction: 0, headsign: 'Northside', seen: 30, measured: 10, even: 10, periods: {} } } };
        const oldFile = join(dir, 'record', 'days', '2026-06-10.json');
        writeFileSync(oldFile, JSON.stringify(old));

        assert.doesNotMatch(build('2026-07-15T14:30:00Z'), /Counting again/);
        assert.deepEqual(JSON.parse(readFileSync(oldFile, 'utf8')), old, 'the relay threw its copies away two weeks ago');

        const out = join(dir, 'history.json');
        run('tools/history/rollup.mjs', [join(dir, 'record'), out, join(dir, 'days-out')]);
        const history = JSON.parse(readFileSync(out, 'utf8'));
        assert.deepEqual(history.olderMethod, ['2026-06-10']);
        assert.deepEqual(history.days.map(day => day.date), ['2026-07-15']);
        assert.equal(history.routes.find(r => r.group === 'X:0').last28[4], 0, 'its ten "even" readings are not added in');
        assert.deepEqual(JSON.parse(readFileSync(join(dir, 'days-out', 'index.json'), 'utf8')).days, ['2026-06-10', '2026-07-15']);
    });
});
