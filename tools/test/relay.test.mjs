/*
 * Tests for the Cloudflare Worker, run in plain Node.
 *
 * The Worker uses three things Node does not provide the same way: the edge cache, the outbound
 * fetch, and the clock. All three are replaced here, which is also what lets these tests check the
 * one promise the relay makes to MARTA - that it never asks more than once per 15 seconds - without
 * sending MARTA anything.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const ENV = { ALLOWED_ORIGINS: 'https://example.github.io, https://other.example' };
const realFetch = globalThis.fetch;
const realNow = Date.now;

let upstreamCalls;
let upstreamFails;
let now;
let edge;
let relay;

async function freshRelay() {
    // A new copy of the module each time, so one test's in-memory cache cannot leak into the next.
    return (await import('../../worker/relay.js?case=' + Math.random())).default;
}

function call(path, { origin, method = 'GET' } = {}) {
    const headers = origin ? { Origin: origin } : {};
    const waiting = [];
    const ctx = { waitUntil: promise => waiting.push(promise) };
    return relay.fetch(new Request('https://relay.test' + path, { method, headers }), ENV, ctx)
        .then(async response => { await Promise.all(waiting); return response; });
}

beforeEach(async () => {
    upstreamCalls = [];
    upstreamFails = false;
    now = 1_800_000_000_000;
    edge = new Map();
    Date.now = () => now;
    globalThis.caches = {
        default: {
            match: async request => edge.get(request.url)?.clone(),
            put: async (request, response) => { edge.set(request.url, response); }
        }
    };
    globalThis.fetch = async url => {
        upstreamCalls.push(String(url));
        if (upstreamFails) return new Response('down', { status: 503 });
        return new Response(new Uint8Array([1, 2, 3, upstreamCalls.length]),
            { headers: { 'Content-Type': 'application/protocol-buffer' } });
    };
    relay = await freshRelay();
});

afterEach(() => {
    globalThis.fetch = realFetch;
    Date.now = realNow;
    delete globalThis.caches;
});

describe('relay', () => {
    test('serves the feed to an allowed site, with the header that lets the page read it', async () => {
        const response = await call('/vehiclepositions.pb', { origin: 'https://example.github.io' });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io');
        assert.equal(response.headers.get('Content-Type'), 'application/protocol-buffer');
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3, 1]);
        assert.match(upstreamCalls[0], /gtfs-rt\.itsmarta\.com.*vehiclepositions\.pb$/);
    });

    test('gives another website the bytes but not permission to read them', async () => {
        const response = await call('/vehiclepositions.pb', { origin: 'https://freeloader.example' });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    });

    test('however many people ask, MARTA is asked once per 15 seconds', async () => {
        for (let i = 0; i < 50; i++) await call('/vehiclepositions.pb');
        assert.equal(upstreamCalls.length, 1);

        now += 14_000;
        assert.equal((await call('/vehiclepositions.pb')).headers.get('X-Headway-Source'), 'memory');
        assert.equal(upstreamCalls.length, 1);

        now += 2_000;
        assert.equal((await call('/vehiclepositions.pb')).headers.get('X-Headway-Source'), 'upstream');
        assert.equal(upstreamCalls.length, 2);
    });

    test('a cold instance reuses what another instance already fetched', async () => {
        await call('/vehiclepositions.pb');
        relay = await freshRelay();                 // same edge cache, empty memory
        const response = await call('/vehiclepositions.pb');
        assert.equal(response.headers.get('X-Headway-Source'), 'edge');
        assert.equal(upstreamCalls.length, 1);
    });

    test('is not an open proxy: the path picks from a list and nothing else gets through', async () => {
        for (const path of ['/https://example.com/', '/vehiclepositions.pb/../secret', '/alerts.pb', '/%2e%2e/x']) {
            assert.equal((await call(path)).status, 404, path);
        }
        assert.equal((await call('/vehiclepositions.pb?url=https://example.com')).status, 200);
        assert.ok(upstreamCalls.every(url => url.startsWith('https://gtfs-rt.itsmarta.com/')));
    });

    test('query strings cannot be used to dodge the cache', async () => {
        await call('/vehiclepositions.pb?a=1');
        await call('/vehiclepositions.pb?a=2');
        await call('/vehiclepositions.pb?' + Math.random());
        assert.equal(upstreamCalls.length, 1);
    });

    test('when MARTA is down, the last good copy is served, marked stale, for two minutes', async () => {
        await call('/vehiclepositions.pb');
        upstreamFails = true;

        now += 60_000;
        const stale = await call('/vehiclepositions.pb');
        assert.equal(stale.status, 200);
        assert.equal(stale.headers.get('X-Headway-Source'), 'stale');
        assert.equal(stale.headers.get('X-Headway-Age'), '60');

        now += 90_000;
        assert.equal((await call('/vehiclepositions.pb')).status, 502);
    });

    test('only reads are allowed, and preflight is answered', async () => {
        assert.equal((await call('/vehiclepositions.pb', { method: 'POST' })).status, 405);
        const preflight = await call('/vehiclepositions.pb', { method: 'OPTIONS', origin: 'https://other.example' });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://other.example');
        assert.equal(upstreamCalls.length, 0);
    });
});
