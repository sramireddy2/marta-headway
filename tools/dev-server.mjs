/*
 * Local stand-in for GitHub Pages plus the relay, so the hosted site can be run and tested with
 * nothing deployed:
 *
 *   npm run dev          then open http://localhost:8788/
 *
 * Serves site/ as static files, and answers /feed/*.pb the way worker/relay.js does - fetch
 * MARTA's feed, hold it for 15 seconds - so MARTA sees one request per 15 seconds however often
 * the page reloads during development.
 *
 *   node tools/dev-server.mjs --replay some.pb    serves a recorded feed instead of the live one
 *   node tools/dev-server.mjs --port 9000         listens somewhere other than 8788
 *
 * No dependencies: Node's own http and fetch.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../site', import.meta.url)));
const portIndex = process.argv.indexOf('--port');
const PORT = Number(portIndex > 0 ? process.argv[portIndex + 1] : process.env.PORT) || 8788;
const FRESH_MS = 15_000;

const UPSTREAM = {
    '/feed/vehiclepositions.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb',
    '/feed/tripupdates.pb': 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/tripupdate/tripupdates.pb'
};

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.webmanifest': 'application/manifest+json'
};

const replayIndex = process.argv.indexOf('--replay');
const replayFile = replayIndex > 0 ? process.argv[replayIndex + 1] : null;

const held = new Map();     // path -> { at, body }

async function feed(path) {
    if (replayFile) return readFile(replayFile);
    const cached = held.get(path);
    if (cached && Date.now() - cached.at < FRESH_MS) return cached.body;

    const response = await fetch(UPSTREAM[path], {
        headers: { 'User-Agent': 'headway-dev/1 (local development; caches 15s)' },
        signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error('upstream returned HTTP ' + response.status);
    const body = Buffer.from(await response.arrayBuffer());
    held.set(path, { at: Date.now(), body });
    return body;
}

const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);

    if (UPSTREAM[path]) {
        try {
            const body = await feed(path);
            response.writeHead(200, { 'Content-Type': 'application/x-protobuf', 'Cache-Control': 'no-store' });
            response.end(body);
        } catch (error) {
            console.error('feed:', error.message);
            response.writeHead(502, { 'Content-Type': 'text/plain' });
            response.end('The transit feed is not responding.\n');
        }
        return;
    }

    // Resolve inside site/ and refuse anything that climbs out of it.
    const file = normalize(join(ROOT, path.endsWith('/') ? path + 'index.html' : path));
    if (file !== ROOT && !file.startsWith(ROOT + sep)) {
        response.writeHead(403).end();
        return;
    }
    try {
        const body = await readFile(file);
        response.writeHead(200, {
            'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        });
        response.end(body);
    } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.end('Not found\n');
    }
});

// Loopback only: this is a development tool, not something to expose to the network.
server.listen(PORT, '127.0.0.1', () => {
    console.log('Headway dev server: http://localhost:' + PORT + '/'
        + (replayFile ? '  (replaying ' + replayFile + ')' : ''));
});
