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
 * worked out later. Every ten minutes it also keeps the list of trips MARTA says are cancelled.
 * That part is off unless a KV namespace is bound as HISTORY.
 *
 * It stores nothing about who asked and sets no cookies. The one secret it may hold is a token
 * that lets it ask GitHub to bring the record up to date (see startRecordRun); the map and the
 * archive work without it.
 *
 * Deploy:   cd worker && npx wrangler deploy
 */

import { encodeBundle, decodeBundle } from './bundle.js';
import { trimTripUpdates } from '../site/core/protobuf.js';

const UPSTREAM = {
    '/vehiclepositions.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb',
    '/tripupdates.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/tripupdate/tripupdates.pb'
};

/** MARTA is never asked for the same feed more often than this. */
const FRESH_SECONDS = 15;

/** If MARTA is failing, the last good copy is served for this long, marked as stale. */
const STALE_SECONDS = 120;

/** The feed the archive keeps whole. Positions are what the gap calculation needs. */
const ARCHIVED_PATH = '/vehiclepositions.pb';

/**
 * The feed that says which trips are cancelled. A bus missing from the vehicle feed and a trip
 * MARTA called off look the same there; this is what tells them apart.
 *
 * Kept every ten minutes and not every two: a cancelled trip stays on the list until it was due
 * to leave, so little is missed. And kept without its arrival predictions, which are 97% of it
 * (see trimTripUpdates): about 20 KB a time, 144 a day, some 60 MB in three weeks.
 *
 * It has a schedule of its own, in wrangler.toml, halfway between the batches. A free Worker is
 * allowed 10 ms of processor time a run, and stepping through a 770 KB feed takes a few of them:
 * sharing the batch's run would put the copies at stake, and they matter more.
 */
const CANCELLATIONS_PATH = '/tripupdates.pb';
const CANCELLATIONS_CRON = '5,15,25,35,45,55 * * * *';
const CANCELLATIONS_EVERY_MS = 10 * 60_000;
const CANCELLATIONS_FIRST_MINUTE = 5;

/**
 * How long a raw copy is kept before Cloudflare deletes it.
 *
 * The copies are working material, not the record: a workflow turns them into small daily
 * summaries within hours, and those are what is kept for good. Three weeks is long enough to
 * recompute a stretch if the method turns out to have been wrong, and short enough that the
 * archive stays well inside the free 1 GB (a copy is 10-30 KB; 720 a day; about 450 MB at most).
 */
const ARCHIVE_DAYS = 21;

/**
 * Copies are taken two minutes apart and stored five at a time.
 *
 * The free plan allows 1,000 writes to the archive a day. One write per copy was 720 of them,
 * which works but sets off Cloudflare's "you have used half your allowance" warning every
 * afternoon and leaves little room for anything else. Five copies to a write is 144, and the
 * lists of cancelled trips (below) make it 288. The copies
 * are exactly as often as before; only the filing changed. The cost is that if a ten-minute batch
 * is cut short, all five copies in it are lost, not one.
 *
 * Waiting between copies costs nothing: the limit on a free Worker is 10 ms of processor time,
 * and a scheduled run may wait on the clock for up to 15 minutes.
 */
const BATCH_COPIES = 5;
const COPY_EVERY_MS = 2 * 60_000;

/** How many times a scheduled copy asks MARTA before giving up, and how long it waits between. */
const ARCHIVE_ATTEMPTS = 3;
const ARCHIVE_RETRY_MS = 5000;

/** The schedule, in wrangler.toml, on which the relay asks GitHub to bring the record up to date. */
const RECORD_CRON = '41 */3 * * *';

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

    /* Three schedules in wrangler.toml arrive here; which one fired is in event.cron. */
    async scheduled(event, env, ctx) {
        if (event.cron === RECORD_CRON) return startRecordRun(env);
        if (event.cron === CANCELLATIONS_CRON) return keepCancellations(event, env);
        return archiveBatch(event, env);
    }
};

/*
 * The archive, written. Runs every ten minutes and takes five copies, two minutes apart.
 *
 * It stores what MARTA sent and does nothing else to it. Working out gaps here would mean
 * loading the timetable into a Worker that is allowed 10 milliseconds of processor time, and
 * would bake today's method into the record. Kept raw, last week can be recomputed with next
 * week's better method.
 *
 * MARTA's server does not always answer: on the first night about one copy in six was missing.
 * So a failed fetch is tried twice more, a few seconds apart. If all three fail, that copy is
 * filed as an empty entry with its time - a hole in the record is honest; a stale copy filed
 * under the wrong time is not - so that whoever reads the hour can tell "MARTA did not answer"
 * from "the schedule never fired".
 */
async function archiveBatch(event, env) {
    if (!env || !env.HISTORY) return;
    const pause = setting(env.ARCHIVE_RETRY_MS, ARCHIVE_RETRY_MS);
    const every = setting(env.ARCHIVE_EVERY_MS, COPY_EVERY_MS);

    // Named for when the batch was due, so the minutes in an hour are always 00, 02 ... 58.
    const due = event.scheduledTime || Date.now();
    const began = Date.now();

    // A firing can arrive long after it was due. On the record's second evening the 23:10 and
    // 23:20 batches ran at 00:00 and 00:10, beside the batches that were due then, and were filed
    // as 23:10 to 23:28: fifty minutes of the wrong time on twenty minutes of copies. By the time
    // a batch is a whole batch late, the next one is already taking these copies, so it is
    // dropped. The gap it leaves is true: nothing was taken then.
    const late = Math.max(0, began - due);
    if (late >= BATCH_COPIES * COPY_EVERY_MS) {
        console.warn('Batch due ' + new Date(due).toISOString() + ' began ' + Math.round(late / 60000)
            + ' minutes late and was not filed.');
        return;
    }
    // A batch that begins a little late stops when the next one is due. On 2 December 2026 the
    // 15:50 batch began at 15:57 and went on to 16:05, beside the 16:00 batch: three copies taken
    // after the hour were filed in the hour before, and whoever read the hours in order met
    // 16:00, 16:02 and 16:04 after 16:05 and took them for copies it already had.
    const copies = [];
    for (let i = 0; i < BATCH_COPIES && late + i * COPY_EVERY_MS < BATCH_COPIES * COPY_EVERY_MS; i++) {
        await sleep(began + i * every - Date.now());
        const entry = await fetchPatiently(ARCHIVED_PATH, pause);
        copies.push({
            // When it was taken, not when it was meant to be: a batch that began three minutes
            // late says so.
            atSeconds: Math.floor((due + late + i * COPY_EVERY_MS) / 1000),
            bytes: entry ? new Uint8Array(entry.body) : new Uint8Array(0)
        });
    }
    await env.HISTORY.put(batchKey(due), encodeBundle(copies), { expirationTtl: ARCHIVE_DAYS * 86400 });
}

const setting = (value, fallback) => value === undefined ? fallback : Number(value);

const sleep = ms => ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : null;

/** Asks MARTA for one feed up to three times. Null if it never answers. */
async function fetchPatiently(path, pause) {
    for (let attempt = 0; attempt < ARCHIVE_ATTEMPTS; attempt++) {
        if (attempt) await sleep(pause);
        try {
            return await fetchUpstream(path, Date.now());
        } catch {
            // tried again
        }
    }
    return null;
}

/*
 * Keeps the list of cancelled trips as it stands now.
 *
 * If MARTA does not answer, or answers with something that is not a feed, nothing is filed: an
 * empty list would read as "nothing was cancelled". Whoever counts the hour sees that it holds
 * fewer lists than six. A firing that comes a whole turn late is dropped, as a batch is.
 */
async function keepCancellations(event, env) {
    if (!env || !env.HISTORY) return;
    const now = Date.now();
    const due = event.scheduledTime || now;
    if (now - due >= CANCELLATIONS_EVERY_MS) return;

    const entry = await fetchPatiently(CANCELLATIONS_PATH, setting(env.ARCHIVE_RETRY_MS, ARCHIVE_RETRY_MS));
    if (!entry) return;
    let bytes;
    try {
        bytes = trimTripUpdates(new Uint8Array(entry.body));
    } catch (error) {
        console.warn('The list of cancelled trips was not kept: ' + error.message);
        return;
    }
    await env.HISTORY.put(listKey(due), encodeBundle([{ atSeconds: Math.floor(now / 1000), bytes }]),
        { expirationTtl: ARCHIVE_DAYS * 86400 });
}

/*
 * Asks GitHub to run the workflow that turns the archive into the daily record.
 *
 * GitHub can run a workflow on a schedule by itself, and history.yml asks it to. In this
 * repository's first day it did not do so once. This relay's own schedule has not missed, so it
 * does the asking. It needs a token that can start workflows in the one repository, stored as a
 * secret (see wrangler.toml); without one this does nothing, and the record waits for GitHub.
 *
 * Asking twice is harmless: a run with nothing new to count changes nothing.
 */
async function startRecordRun(env) {
    if (!env || !env.GITHUB_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPO || '')) return;
    const workflow = /^[\w.-]+\.ya?ml$/.test(env.GITHUB_WORKFLOW || '') ? env.GITHUB_WORKFLOW : 'history.yml';
    const response = await fetch(
        'https://api.github.com/repos/' + env.GITHUB_REPO + '/actions/workflows/' + workflow + '/dispatches', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer ' + env.GITHUB_TOKEN,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'Content-Type': 'application/json',
                'User-Agent': USER_AGENT
            },
            body: JSON.stringify({ ref: 'main' })
        });
    // Thrown so that the failure shows in the Worker's log; the token is not part of the message.
    if (!response.ok) throw new Error('GitHub would not start the record run: HTTP ' + response.status);
}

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

/**
 * "b/2026-11-29T15/10" for the batch that was due at 15:10 UTC. Sorts by time; lists by hour.
 *
 * Copies taken before batching were filed one to a key, as "vp/2026-11-29T15/02". Those are
 * still read for as long as they are kept.
 */
function batchKey(epochMs) {
    const iso = new Date(epochMs).toISOString();        // 2026-11-29T15:10:07.000Z
    return 'b/' + iso.slice(0, 13) + '/' + iso.slice(14, 16);
}

/** "t/2026-11-29T15/05" for the list of cancelled trips due to be taken at 15:05 UTC. */
const listKey = epochMs => 't' + batchKey(epochMs).slice(1);

/*
 *   GET /archive                 what is being kept, as JSON
 *   GET /archive/2026-11-29T15   every copy taken in that hour (UTC), in one response
 *   GET /archive/trips/2026-11-29T15   the lists of cancelled trips kept in that hour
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
            feed: ARCHIVED_PATH, everyMinutes: COPY_EVERY_MS / 60_000, keptDays: ARCHIVE_DAYS,
            hours: '/archive/YYYY-MM-DDTHH (UTC)',
            cancelledTrips: '/archive/trips/YYYY-MM-DDTHH (UTC)', cancelledEveryMinutes: CANCELLATIONS_EVERY_MS / 60_000
        }) + '\n', { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    const match = /^\/archive\/(trips\/)?(\d{4}-\d{2}-\d{2}T\d{2})$/.exec(pathname);
    const hourStart = match ? Date.parse(match[2] + ':00:00Z') : NaN;
    if (!match || Number.isNaN(hourStart)) {
        return new Response('Ask for an hour as /archive/YYYY-MM-DDTHH, in UTC.\n', { status: 404, headers: text });
    }
    const lists = Boolean(match[1]);
    const hour = match[2];

    // Nothing is kept from before the retention period or from the future, so those are
    // answered without spending one of the day's limited listings of the archive.
    const now = Date.now();
    if (hourStart > now || hourStart < now - (ARCHIVE_DAYS + 1) * 86_400_000) {
        return new Response('Nothing is kept for that hour.\n', { status: 404, headers: text });
    }

    // Ten minutes' grace after the hour ends, while its last batch is still being written.
    const finished = now > hourStart + 70 * 60 * 1000;
    const cacheKey = new Request('https://relay.headway.invalid/archive/' + (lists ? 'trips/' : '') + hour);
    if (finished) {
        const cached = await caches.default.match(cacheKey);
        if (cached) return withHeaders(cached, cors);
    }

    const copies = await (lists ? readLists(hourStart, env) : readCopies(hour, hourStart, env));
    if (!copies) return new Response('Nothing was recorded in that hour.\n', { status: 404, headers: text });
    copies.sort((a, b) => a.atSeconds - b.atSeconds);

    // An empty entry is a copy that could not be taken because MARTA did not answer.
    const missed = copies.filter(copy => !copy.bytes.length).length;

    const response = new Response(encodeBundle(copies), {
        headers: {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': finished ? 'public, max-age=86400' : 'no-store',
            'Access-Control-Expose-Headers': 'X-Headway-Copies, X-Headway-Missed',
            'X-Headway-Copies': String(copies.length - missed),
            'X-Headway-Missed': String(missed)
        }
    });
    if (finished) ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
    return withHeaders(response, cors);
}

/** The hour's copies of the vehicle feed, or null if there are none. */
async function readCopies(hour, hourStart, env) {
    // Batches of five, and - for hours from before batching - copies filed one to a key.
    const [batches, singles] = await Promise.all([
        env.HISTORY.list({ prefix: 'b/' + hour + '/' }),
        env.HISTORY.list({ prefix: 'vp/' + hour + '/' })
    ]);
    if (!batches.keys.length && !singles.keys.length) return null;

    const copies = [];
    for (const { name } of batches.keys) {
        const body = await env.HISTORY.get(name, 'arrayBuffer');
        if (body) copies.push(...decodeBundle(new Uint8Array(body)));
    }
    for (const { name } of singles.keys) {
        const body = await env.HISTORY.get(name, 'arrayBuffer');
        if (!body) continue;        // expired between the list and the read
        const minute = Number(name.slice(name.lastIndexOf('/') + 1));
        copies.push({ atSeconds: Math.floor(hourStart / 1000) + minute * 60, bytes: new Uint8Array(body) });
    }
    return copies;
}

/**
 * The hour's lists of cancelled trips, or null if there are none.
 *
 * There are only six keys they can be under, so they are read by name: a read is one of 100,000
 * a day, and a listing one of 1,000.
 */
async function readLists(hourStart, env) {
    const keys = Array.from({ length: 3_600_000 / CANCELLATIONS_EVERY_MS }, (_, i) =>
        listKey(hourStart + CANCELLATIONS_FIRST_MINUTE * 60_000 + i * CANCELLATIONS_EVERY_MS));
    const bodies = await Promise.all(keys.map(key => env.HISTORY.get(key, 'arrayBuffer')));
    const found = bodies.filter(Boolean);
    return found.length ? found.flatMap(body => decodeBundle(new Uint8Array(body))) : null;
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
