/*
 * Headway relay - a Cloudflare Worker.
 *
 * The hosted site runs entirely in the browser, and a browser cannot read MARTA's live feed: the
 * feed does not send an Access-Control-Allow-Origin header, so the request is made and the
 * response is thrown away. This relay is the smallest thing that fixes that. It does three jobs
 * for the live map:
 *
 *   1. Fetches one of two fixed MARTA URLs. It is not an open proxy - the path picks from a list,
 *      and nothing a caller sends can change where the request goes.
 *   2. Remembers the answer for 15 seconds. A thousand people with the page open cost MARTA the
 *      same four requests a minute as one person does.
 *   3. Adds the header that lets the page read it, for the origins listed in ALLOWED_ORIGINS.
 *
 * And one for the record (see "the archive" below): every two minutes it keeps a copy of the
 * vehicle feed, exactly as MARTA sent it, so that what the buses were doing last Tuesday can be
 * worked out later. That part is off unless a KV namespace is bound as HISTORY.
 *
 * It holds no secrets, stores nothing about who asked, and sets no cookies.
 *
 * Deploy:   cd worker && npx wrangler deploy
 */

import { encodeBundle } from './bundle.js';

const UPSTREAM = {
    '/vehiclepositions.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb',
    '/tripupdates.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/tripupdate/tripupdates.pb'
};

/** MARTA is never asked for the same feed more often than this. */
const FRESH_SECONDS = 15;

/** If MARTA is failing, the last good copy is served for this long, marked as stale. */
const STALE_SECONDS = 120;

/** The feed the archive keeps. Positions are what the gap calculation needs; nothing else is. */
const ARCHIVED_PATH = '/vehiclepositions.pb';

/**
 * How long a raw copy is kept before Cloudflare deletes it.
 *
 * The copies are working material, not the record: a workflow turns them into small daily
 * summaries within hours, and those are what is kept for good. Three weeks is long enough to
 * recompute a stretch if the method turns out to have been wrong, and short enough that the
 * archive stays well inside the free 1 GB (a copy is 10-30 KB; 720 a day; about 450 MB at most).
 */
const ARCHIVE_DAYS = 21;

/** How many times a scheduled copy asks MARTA before giving up, and how long it waits between. */
const ARCHIVE_ATTEMPTS = 3;
const ARCHIVE_RETRY_MS = 5000;

/** A note that a copy could not be taken is only of use while the hole is being looked into. */
const MISS_DAYS = 7;

const USER_AGENT = 'headway-relay/1 (public transit bunching map; caches 15s)';

/*
 * Kept between requests for as long as Cloudflare keeps this instance of the Worker alive, which
 * under steady traffic is most of the time. The edge cache below covers the rest. Two layers
 * because neither is guaranteed alone and the point - sparing MARTA's server - is worth both.
 */
const memory = new Map();       // path -> { at, body, contentType }

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const cors = corsHeaders(request, env);

        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Max-Age': '86400' } });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, OPTIONS' } });
        }

        if (url.pathname === '/archive' || url.pathname.startsWith('/archive/')) {
            // Open to any website, unlike the live feed: the archive is published data, and an
            // hour that is over is served from the edge cache without costing anything.
            return archive(url.pathname, env, ctx, { 'Access-Control-Allow-Origin': '*' });
        }

        const upstream = UPSTREAM[url.pathname];
        if (!upstream) {
            return new Response(
                'Headway relay. Feeds: ' + Object.keys(UPSTREAM).join(', ') + '\n',
                { status: url.pathname === '/' ? 200 : 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }

        const now = Date.now();
        const held = memory.get(url.pathname);
        if (held && now - held.at < FRESH_SECONDS * 1000) {
            return respond(held, cors, 'memory');
        }

        // The edge cache is shared by every instance in this data centre. The key is a fixed
        // synthetic URL, so query strings and headers cannot be used to dodge or poison it.
        const cacheKey = new Request('https://relay.headway.invalid' + url.pathname);
        const cache = caches.default;
        const cached = await cache.match(cacheKey);
        if (cached) {
            const entry = {
                at: Number(cached.headers.get('X-Fetched-At')) || now,
                body: await cached.arrayBuffer(),
                contentType: cached.headers.get('Content-Type')
            };
            if (now - entry.at < FRESH_SECONDS * 1000) {
                memory.set(url.pathname, entry);
                return respond(entry, cors, 'edge');
            }
        }

        try {
            const entry = await fetchUpstream(url.pathname, now);
            ctx.waitUntil(cache.put(cacheKey, new Response(entry.body, {
                headers: {
                    'Content-Type': entry.contentType,
                    'Cache-Control': 'public, max-age=' + FRESH_SECONDS,
                    'X-Fetched-At': String(now)
                }
            })));
            return respond(entry, cors, 'upstream');
        } catch (error) {
            // MARTA is down or slow. An old picture labelled as old beats an error page, and the
            // site shows the data's real age either way.
            if (held && now - held.at < STALE_SECONDS * 1000) {
                return respond(held, cors, 'stale');
            }
            return new Response('The transit feed is not responding.\n', {
                status: 502,
                headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
            });
        }
    },

    /*
     * The archive, written. Runs on the schedule in wrangler.toml - every two minutes.
     *
     * It stores what MARTA sent and does nothing else to it. Working out gaps here would mean
     * loading the timetable into a Worker that is allowed 10 milliseconds of processor time, and
     * would bake today's method into the record. Kept raw, last week can be recomputed with next
     * week's better method.
     *
     * MARTA's server does not always answer: on the first night about one copy in six was
     * missing. So a failed fetch is tried twice more, a few seconds apart. If all three fail,
     * nothing is stored under that minute - a two-minute hole in the record is honest; a stale
     * copy filed under the wrong time is not - but the failure itself is noted, so that a hole
     * can be told apart from the schedule not having fired at all.
     */
    async scheduled(event, env, ctx) {
        if (!env || !env.HISTORY) return;
        const at = event.scheduledTime || Date.now();
        const pause = env.ARCHIVE_RETRY_MS === undefined ? ARCHIVE_RETRY_MS : Number(env.ARCHIVE_RETRY_MS);

        let entry = null;
        let failure = null;
        for (let attempt = 0; attempt < ARCHIVE_ATTEMPTS && !entry; attempt++) {
            if (attempt && pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
            try {
                entry = await fetchUpstream(ARCHIVED_PATH, Date.now());
            } catch (error) {
                failure = error;
            }
        }
        if (!entry) {
            await env.HISTORY.put(sampleKey(at, 'miss'), String((failure && failure.message) || failure).slice(0, 200),
                { expirationTtl: MISS_DAYS * 86400 });
            return;
        }
        await env.HISTORY.put(sampleKey(at), entry.body, { expirationTtl: ARCHIVE_DAYS * 86400 });
    }
};

/** One request to MARTA. Whoever is looking at the map gets the benefit of it too. */
async function fetchUpstream(path, now) {
    const response = await fetch(UPSTREAM[path], { headers: { 'User-Agent': USER_AGENT } });
    if (!response.ok) throw new Error('upstream returned HTTP ' + response.status);
    const entry = {
        at: now,
        body: await response.arrayBuffer(),
        contentType: response.headers.get('Content-Type') || 'application/x-protobuf'
    };
    memory.set(path, entry);
    return entry;
}

function respond(entry, cors, source) {
    return new Response(entry.body, {
        headers: {
            ...cors,
            'Content-Type': entry.contentType,
            // The page decides when to ask again; nothing between here and there should hold a copy.
            'Cache-Control': 'no-store',
            'X-Headway-Source': source,
            'X-Headway-Age': String(Math.round((Date.now() - entry.at) / 1000))
        }
    });
}

// ------------------------------------------------------------------------ the archive, read

/** "vp/2026-11-29T15/02" for a copy taken at 15:02 UTC. Sorts by time; lists by hour. */
function sampleKey(epochMs, kind = 'vp') {
    const iso = new Date(epochMs).toISOString();        // 2026-11-29T15:02:07.000Z
    return kind + '/' + iso.slice(0, 13) + '/' + iso.slice(14, 16);
}

/*
 *   GET /archive                 what is being kept, as JSON
 *   GET /archive/2026-11-29T15   every copy taken in that hour (UTC), in one response
 *
 * An hour is the unit because that is what the workflow asks for: thirty copies in one request,
 * not thirty requests. The format is in bundle.js.
 *
 * The copies are MARTA's public data, so this is open. What it could cost if someone hammered it
 * is the day's allowance of reads from the archive, which would delay the daily record and
 * nothing else: the live map does not touch the archive. An hour that is over never changes, so
 * it is cached at the edge and repeat requests do not reach the archive at all.
 */
async function archive(pathname, env, ctx, cors) {
    const text = { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
    if (!env || !env.HISTORY) {
        return new Response('History is not being recorded on this relay.\n', { status: 404, headers: text });
    }
    if (pathname === '/archive' || pathname === '/archive/') {
        return new Response(JSON.stringify({
            feed: ARCHIVED_PATH, everyMinutes: 2, keptDays: ARCHIVE_DAYS, hours: '/archive/YYYY-MM-DDTHH (UTC)'
        }) + '\n', { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    const match = /^\/archive\/(\d{4}-\d{2}-\d{2}T\d{2})$/.exec(pathname);
    const hourStart = match ? Date.parse(match[1] + ':00:00Z') : NaN;
    if (!match || Number.isNaN(hourStart)) {
        return new Response('Ask for an hour as /archive/YYYY-MM-DDTHH, in UTC.\n', { status: 404, headers: text });
    }
    const hour = match[1];

    // Five minutes' grace after the hour ends, in case the last copy is still being written.
    const finished = Date.now() > hourStart + 65 * 60 * 1000;
    const cacheKey = new Request('https://relay.headway.invalid/archive/' + hour);
    if (finished) {
        const cached = await caches.default.match(cacheKey);
        if (cached) return withHeaders(cached, cors);
    }

    const prefix = 'vp/' + hour + '/';
    const listed = await env.HISTORY.list({ prefix });
    const names = listed.keys.map(k => k.name).sort();
    if (!names.length) {
        return new Response('Nothing was recorded in that hour.\n', { status: 404, headers: text });
    }

    const copies = [];
    for (const name of names) {
        const body = await env.HISTORY.get(name, 'arrayBuffer');
        if (!body) continue;        // expired between the list and the read
        const minute = Number(name.slice(prefix.length));
        copies.push({ atSeconds: Math.floor(hourStart / 1000) + minute * 60, bytes: new Uint8Array(body) });
    }

    // How many copies in this hour could not be taken because MARTA did not answer.
    const missed = await env.HISTORY.list({ prefix: 'miss/' + hour + '/' });

    const response = new Response(encodeBundle(copies), {
        headers: {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': finished ? 'public, max-age=86400' : 'no-store',
            'Access-Control-Expose-Headers': 'X-Headway-Copies, X-Headway-Missed',
            'X-Headway-Copies': String(copies.length),
            'X-Headway-Missed': String(missed.keys.length)
        }
    });
    if (finished) ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
    return withHeaders(response, cors);
}

function withHeaders(response, extra) {
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
}

/*
 * Only the listed sites may read the response from a browser.
 *
 * The data is public, so this is not secrecy. It is so that someone else's website cannot quietly
 * run on your free request allowance. It does not stop a script or curl, which ignore CORS - the
 * path allow-list and the 15-second cache are what bound the cost of those.
 */
function corsHeaders(request, env) {
    const origin = request.headers.get('Origin');
    const allowed = String((env && env.ALLOWED_ORIGINS) || '*').split(',').map(s => s.trim()).filter(Boolean);
    const headers = { Vary: 'Origin' };
    if (allowed.includes('*')) headers['Access-Control-Allow-Origin'] = '*';
    else if (origin && allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
    if (headers['Access-Control-Allow-Origin']) headers['Access-Control-Expose-Headers'] = 'X-Headway-Source, X-Headway-Age';
    return headers;
}
