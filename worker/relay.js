/*
 * Headway relay - a Cloudflare Worker.
 *
 * The hosted site runs entirely in the browser, and a browser cannot read MARTA's live feed: the
 * feed does not send an Access-Control-Allow-Origin header, so the request is made and the
 * response is thrown away. This relay is the smallest thing that fixes that. It does three jobs
 * and nothing else:
 *
 *   1. Fetches one of two fixed MARTA URLs. It is not an open proxy - the path picks from a list,
 *      and nothing a caller sends can change where the request goes.
 *   2. Remembers the answer for 15 seconds. A thousand people with the page open cost MARTA the
 *      same four requests a minute as one person does.
 *   3. Adds the header that lets the page read it, for the origins listed in ALLOWED_ORIGINS.
 *
 * It holds no secrets, stores nothing about who asked, and sets no cookies.
 *
 * Deploy:   cd worker && npx wrangler deploy
 */

const UPSTREAM = {
    '/vehiclepositions.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb',
    '/tripupdates.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/tripupdate/tripupdates.pb'
};

/** MARTA is never asked for the same feed more often than this. */
const FRESH_SECONDS = 15;

/** If MARTA is failing, the last good copy is served for this long, marked as stale. */
const STALE_SECONDS = 120;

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
            const response = await fetch(upstream, {
                headers: { 'User-Agent': 'headway-relay/1 (public transit bunching map; caches 15s)' }
            });
            if (!response.ok) throw new Error('upstream returned HTTP ' + response.status);

            const entry = {
                at: now,
                body: await response.arrayBuffer(),
                contentType: response.headers.get('Content-Type') || 'application/x-protobuf'
            };
            memory.set(url.pathname, entry);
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
    }
};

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
