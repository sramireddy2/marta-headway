/*
 * Headway, hosted version.
 *
 * There is no server behind this page. It downloads the timetable once, then a few times a minute
 * fetches MARTA's live vehicle feed through a relay and works out the gaps between buses here, in
 * the browser. The maths lives in core/ and has no DOM in it; this file is fetching and drawing.
 *
 * Two rules carried over from the server-backed map, because they are what keep it smooth:
 *
 *   1. Reuse DOM and Leaflet objects instead of recreating them on every update.
 *   2. Say honestly when the data is old, rather than showing a confident map of the past.
 */
import { FEED_URL, POLL_SECONDS, TILE_URL, TILE_ATTRIBUTION } from './config.js';
import { decodeVehiclePositions } from './core/protobuf.js';
import { decodeShapes, Timetable, agencyClock } from './core/timetable.js';
import { HeadwayEngine, FRESH_MS } from './core/engine.js';
import { durationSeconds } from './core/episodes.js';

const L = window.L;

// Status colours are read from the stylesheet, so the legend and the map dots cannot disagree.
const css = getComputedStyle(document.documentElement);
const STATUSES = ['SEVERE_BUNCHING', 'BUNCHING', 'ON_SCHEDULE', 'GAPPING', 'SEVERE_GAPPING', 'LAYOVER'];
const COLOUR = {};
for (const status of STATUSES) COLOUR[status] = css.getPropertyValue('--' + cssClass(status)).trim();
const UNKNOWN = COLOUR.LAYOVER;

const LABEL = {
    SEVERE_BUNCHING: 'running together',
    BUNCHING: 'bunched',
    ON_SCHEDULE: 'evenly spaced',
    GAPPING: 'spread out',
    SEVERE_GAPPING: 'long gap',
    LAYOVER: 'at the end of the line'
};

function cssClass(status) {
    return status ? status.toLowerCase().replace(/_/g, '-') : 'layover';
}

// ---------------------------------------------------------------- map

// preferCanvas draws every marker into one <canvas> rather than one SVG node each, which is the
// difference between a phone staying responsive and a phone spending its life in layout.
const map = L.map('map', { preferCanvas: true, zoomControl: true }).setView([33.755, -84.39], 11);

L.tileLayer(TILE_URL, {
    maxZoom: 19,
    attribution: TILE_ATTRIBUTION + ' &middot; transit data: MARTA'
}).addTo(map);

const routeLayer = L.layerGroup().addTo(map);
const markers = new Map();          // vehicleId -> L.CircleMarker
let fittedOnce = false;

/*
 * Framing the map has to wait until the map has a size.
 *
 * Opened in a background tab, the page lays out at 0x0. Asking Leaflet to fit some bounds into a
 * zero-sized box answers "zoom 0" - the whole planet, every bus in Atlanta under one dot - and
 * nothing ever corrects it, because the first fit was the only one. So a fit requested while the
 * map is invisible is held, and applied the moment the map is actually on screen.
 */
let pendingFit = null;

function fitWhenVisible(bounds, options) {
    const size = map.getSize();
    if (size.x > 0 && size.y > 0) {
        pendingFit = null;
        map.fitBounds(bounds, options);
    } else {
        pendingFit = [bounds, options];
    }
}

// Leaflet measures its container once. A ResizeObserver catches the cases a window resize event
// does not: the page opened in a background tab, or the panel changing the map's size.
new ResizeObserver(() => {
    map.invalidateSize();
    if (pendingFit) fitWhenVisible(...pendingFit);
}).observe(document.getElementById('map'));

// ---------------------------------------------------------------- state

let timetable = null;
let engine = null;
let snapshot = null;
let selectedRoute = readSelectedRoute();
let lastFetchOkAt = 0;

const feedUrl = resolveFeedUrl();

function resolveFeedUrl() {
    // On your own machine the dev server plays the relay's part. The real relay only lets the
    // published site read it, so a page on localhost asking it would be refused by the browser.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    if (local) return 'feed/vehiclepositions.pb';
    return FEED_URL || null;
}

// ---------------------------------------------------------------- rendering

/**
 * Which status applies to each bus.
 *
 * A bus does not know whether it is bunched; its route-and-direction does. Each route record
 * lists the buses it measured, so inverting that gives every bus its group's verdict.
 */
function statusIndex(routes) {
    const byVehicle = new Map();
    for (const route of routes) {
        for (const id of route.layoverVehicles) byVehicle.set(id, { status: 'LAYOVER', route });
        for (const id of route.orderedVehicles) byVehicle.set(id, { status: route.status, route });
    }
    return byVehicle;
}

function render() {
    if (!snapshot) return;
    const byVehicle = statusIndex(snapshot.routes);

    // Buses named in an open alert get a white ring: the specific pair, not the whole route.
    const flagged = new Set();
    for (const alert of snapshot.alerts) for (const id of alert.vehicles) flagged.add(id);

    const seen = new Set();
    const points = [];

    for (const bus of snapshot.vehicles) {
        if (selectedRoute && bus.routeShortName !== selectedRoute) continue;
        seen.add(bus.vehicleId);

        const info = byVehicle.get(bus.vehicleId);
        const stale = bus.timestampMs < snapshot.generatedAtMs - FRESH_MS;
        const status = info && !stale ? info.status : null;
        const colour = status ? COLOUR[status] || UNKNOWN : UNKNOWN;
        const ringed = flagged.has(bus.vehicleId);
        const position = [bus.latitude, bus.longitude];
        points.push(position);

        let marker = markers.get(bus.vehicleId);
        if (!marker) {
            marker = L.circleMarker(position, { radius: 5, weight: 1.5 });
            // A function, not a string: built when someone opens the popup, from whatever the
            // marker holds at that moment, instead of for every bus on every update.
            marker.bindPopup(() => popupHtml(marker.$bus, marker.$info, marker.$stale));
            marker.addTo(map);
            markers.set(bus.vehicleId, marker);
        } else {
            // Moved, not recreated: recreating would flicker and slam shut an open popup.
            marker.setLatLng(position);
        }

        marker.$bus = bus;
        marker.$info = info;
        marker.$stale = stale;
        // A bus with no verdict is still a bus someone is waiting for. It gets a light outline so
        // it stays findable on the map instead of fading into the streets.
        marker.setStyle({
            color: ringed ? '#ffffff' : status ? colour : '#aeb8c4',
            weight: ringed ? 2 : 1.5,
            fillColor: colour,
            fillOpacity: status ? 0.9 : 0.7,
            radius: ringed ? 7 : 5
        });
    }

    for (const [id, marker] of markers) {
        if (!seen.has(id)) {
            map.removeLayer(marker);
            markers.delete(id);
        }
    }

    if (!fittedOnce && !selectedRoute && points.length > 2) {
        fitWhenVisible(L.latLngBounds(points).pad(0.05));
        fittedOnce = true;
    }

    renderAlerts(snapshot.alerts);
    renderRouteCard();
    renderStats();
}

function popupHtml(bus, info, stale) {
    const route = info && info.route;
    const status = info && !stale ? info.status : null;
    const rows = ['<b>Bus ' + esc(bus.vehicleId) + '</b><br>'];

    rows.push(row('Route', bus.routeShortName
        ? esc(bus.routeShortName + (bus.routeLongName ? ' — ' + bus.routeLongName : ''))
        : esc(bus.routeId)));
    if (bus.headsign) rows.push(row('Toward', esc(bus.headsign)));
    if (status) {
        rows.push(row('Status', '<span style="color:' + (COLOUR[status] || UNKNOWN) + '">'
            + esc(LABEL[status] || status) + '</span>'));
    } else if (bus.offRoute) {
        rows.push(row('Status', 'off its route, probably not in service'));
    } else if (stale) {
        rows.push(row('Status', 'no recent position'));
    }
    if (status && status !== 'LAYOVER' && route && route.minGapMetres != null) {
        rows.push(row('Closest pair', distance(route.minGapMetres) + ' apart'));
    }
    if (bus.speedMetersPerSecond != null) {
        rows.push(row('Speed', Math.round(bus.speedMetersPerSecond * 2.23694) + ' mph'));
    }
    rows.push(row('Seen', ago(bus.timestampMs) + ' ago'));
    return rows.join('');
}

const row = (key, value) => '<span class="k">' + key + '</span>' + value + '<br>';

// ---------------------------------------------------------------- plain language

/** What a route record means to someone waiting at a stop. */
function explain(route) {
    const scheduled = route.scheduledHeadwaySeconds;
    const speed = route.averageSpeedMps;
    const every = scheduled ? 'every ' + minutes(scheduled) : null;

    const timetabled = every ? ' Scheduled ' + every + '.' : '';
    if (route.vehicleCount === 0) return 'Buses are waiting at the end of the line.' + timetabled;
    if (route.vehicleCount === 1) {
        return 'One bus on the road in this direction, so there is no gap to measure.' + timetabled;
    }
    // A direction with branches or short-turns is measured pair by pair, on road two buses share.
    const several = route.severalPaths;
    if (several && !route.gapsMetres.length) {
        return 'The buses out now are on different branches of this route, so there is no gap '
            + 'between them to measure.' + timetabled;
    }
    if (!route.status) return 'No timetable to compare against at this hour.';

    const gap = route.worstGapMetres != null ? route.worstGapMetres : route.minGapMetres;
    const here = several ? ' on the stretch they share' : '';

    const closest = route.observedHeadwaySeconds != null ? minutes(route.observedHeadwaySeconds) : null;
    const longest = speed > 0 && route.maxGapMetres != null ? minutes(route.maxGapMetres / speed) : null;

    switch (route.status) {
        case 'SEVERE_BUNCHING':
        case 'BUNCHING':
            return 'Two buses are only ' + distance(gap) + ' apart (about ' + closest
                + ', scheduled ' + every + here + ').'
                + (longest && !several && route.gapsMetres.length > 1
                    ? ' The longest wait between buses is about ' + longest + '.'
                    : ' A longer wait usually follows a pair like this.');
        case 'GAPPING':
        case 'SEVERE_GAPPING':
            return 'Buses are about ' + closest + ' apart at their closest, against a scheduled '
                + minutes(scheduled) + here + '. Expect a longer wait than the timetable says.';
        default:
            return 'Evenly spaced. Scheduled ' + every + here + '.';
    }
}

// ---------------------------------------------------------------- route card

const routeCard = document.getElementById('route-card');
let routeCardSignature = '';

function renderRouteCard() {
    if (!selectedRoute || !timetable) {
        if (!routeCard.hidden) { routeCard.hidden = true; routeCardSignature = ''; }
        return;
    }
    const route = timetable.routes.find(r => r.shortName === selectedRoute);
    const records = snapshot ? snapshot.routes.filter(r => r.routeShortName === selectedRoute) : [];

    let html = '<h2><span class="a-route">' + esc(selectedRoute) + '</span> '
        + esc(route ? route.longName : '') + '</h2>';
    if (!records.length) {
        html += '<p class="rc-line">No buses are reporting on this route right now.</p>';
    }
    for (const record of records) {
        const status = record.vehicleCount >= 2 ? record.status : null;
        const buses = record.vehicleCount + record.layoverVehicles.length;
        html += '<div class="rc-dir ' + cssClass(status) + '">'
            + '<div class="rc-top"><span class="rc-toward">'
            + esc(record.headsign ? 'Toward ' + record.headsign : 'Direction ' + record.directionId)
            + '</span><span class="rc-status" style="color:' + (status ? COLOUR[status] : UNKNOWN) + '">'
            + esc(status ? LABEL[status] : buses + (buses === 1 ? ' bus' : ' buses')) + '</span></div>'
            + '<p class="rc-line">' + esc(explain(record)) + '</p></div>';
    }
    if (html !== routeCardSignature) {
        routeCard.innerHTML = html;
        routeCardSignature = html;
    }
    routeCard.hidden = false;
}

// ---------------------------------------------------------------- alert panel

const alertList = document.getElementById('alerts');
const alertsEmpty = document.getElementById('alerts-empty');
let alertSignature = null;

// Rebuilt only when something a row shows has changed: rebuilding every update would reset the
// scroll position and cancel a tap in progress.
function renderAlerts(alerts) {
    const signature = alerts
        .map(a => [a.id, a.status, a.worstStatus, Math.floor(durationSeconds(a) / 60), a.vehicles.join('+')].join(','))
        .join('|');
    if (signature === alertSignature) return;
    alertSignature = signature;

    alertsEmpty.style.display = alerts.length ? 'none' : 'block';
    alertList.textContent = '';

    for (const alert of alerts) {
        const li = document.createElement('li');
        li.className = cssClass(alert.worstStatus);
        li.tabIndex = 0;

        const recovering = alert.status !== alert.worstStatus;
        const top = document.createElement('div');
        top.className = 'a-top';
        top.innerHTML =
            '<span class="a-route">' + esc(alert.routeShortName || alert.headwayGroup) + '</span>'
            + '<span class="a-name">' + esc(alert.headsign ? 'toward ' + alert.headsign : alert.routeLongName || '') + '</span>'
            + '<span class="a-ratio" style="color:' + (COLOUR[alert.worstStatus] || UNKNOWN) + '">'
            + esc(LABEL[alert.worstStatus] || '') + '</span>';

        const meta = document.createElement('div');
        meta.className = 'a-meta';
        const seconds = durationSeconds(alert);
        meta.innerHTML =
            (alert.gapMetres != null ? 'closest pair ' + distance(alert.gapMetres) + ' apart' : '')
            + (alert.scheduledHeadwaySeconds ? '<span class="sep">|</span>scheduled every ' + minutes(alert.scheduledHeadwaySeconds) : '')
            // "at least": this page only knows how long IT has been watching, not when it began.
            + (seconds >= 60 ? '<span class="sep">|</span>for at least ' + minutes(seconds) : '')
            + (recovering ? '<span class="sep">|</span><span class="a-recovering">easing</span>' : '');

        li.append(top, meta);
        const go = () => locate(alert);
        li.addEventListener('click', go);
        li.addEventListener('keydown', event => { if (event.key === 'Enter') go(); });
        alertList.append(li);
    }
}

/** Frames the buses involved, so "route 51 is bunched" becomes "and here they are". */
function locate(alert) {
    if (selectedRoute && selectedRoute !== alert.routeShortName) selectRoute('');
    const points = alert.vehicles.map(id => markers.get(id)).filter(Boolean).map(m => m.getLatLng());
    if (!points.length) return;
    if (points.length === 1) map.setView(points[0], 15);
    else fitWhenVisible(L.latLngBounds(points).pad(0.6), { maxZoom: 15 });
}

// ---------------------------------------------------------------- header

const stats = {
    buses: document.getElementById('stat-buses'),
    routes: document.getElementById('stat-routes'),
    alerts: document.getElementById('stat-alerts')
};

function renderStats() {
    const running = new Set();
    for (const bus of snapshot.vehicles) if (bus.routeShortName) running.add(bus.routeShortName);
    set(stats.buses, snapshot.vehicles.length);
    set(stats.routes, running.size);
    set(stats.alerts, snapshot.alerts.length);
}

function set(node, value) {
    const text = String(value);
    if (node.textContent !== text) node.textContent = text;
}

const connBadge = document.getElementById('conn');
const connText = document.getElementById('conn-text');

function setConnection(state, text) {
    if (connBadge.className !== 'conn ' + state) connBadge.className = 'conn ' + state;
    set(connText, text);
}

const notice = document.getElementById('notice');

function showNotice(html) {
    notice.innerHTML = html;
    notice.hidden = false;
}

/*
 * The badge reports the age of the DATA, not the health of the connection. A request can succeed
 * and return a feed MARTA stopped updating ten minutes ago, and a green "live" over a frozen map
 * is the one thing this page must never show.
 */
function renderFreshness() {
    if (!snapshot) return;
    const age = Math.max(0, Math.round((Date.now() - snapshot.generatedAtMs) / 1000));
    if (age <= 90) setConnection('live', 'live · ' + age + 's ago');
    else if (age <= 300) setConnection('connecting', 'delayed · ' + duration(age));
    else setConnection('down', 'feed stale · ' + duration(age));
}

// ---------------------------------------------------------------- route picker

const routeSelect = document.getElementById('route-filter');

function readSelectedRoute() {
    const fromHash = new URLSearchParams(location.hash.slice(1)).get('route');
    if (fromHash) return fromHash;
    try { return localStorage.getItem('headway.route') || ''; } catch { return ''; }
}

function fillRoutePicker() {
    for (const route of timetable.routes) {
        const option = document.createElement('option');
        option.value = route.shortName;
        option.textContent = route.shortName + (route.longName ? ' — ' + route.longName : '');
        routeSelect.append(option);
    }
    if (selectedRoute && !timetable.routes.some(r => r.shortName === selectedRoute)) selectedRoute = '';
    routeSelect.value = selectedRoute;
    routeSelect.addEventListener('change', () => selectRoute(routeSelect.value));
    window.addEventListener('hashchange', () => {
        const next = new URLSearchParams(location.hash.slice(1)).get('route') || '';
        if (next !== selectedRoute) selectRoute(next);
    });
}

function selectRoute(shortName) {
    selectedRoute = timetable.routes.some(r => r.shortName === shortName) ? shortName : '';
    routeSelect.value = selectedRoute;
    try { localStorage.setItem('headway.route', selectedRoute); } catch { /* private mode */ }
    // The address carries the choice, so "look at route 39" can be sent to someone as a link.
    history.replaceState(null, '', selectedRoute ? '#route=' + encodeURIComponent(selectedRoute) : location.pathname + location.search);
    drawRoute(true);
    render();
}

/** Draws every path the selected route follows. */
function drawRoute(fit) {
    routeLayer.clearLayers();
    if (!selectedRoute) return;
    const route = timetable.routes.find(r => r.shortName === selectedRoute);
    // Deliberately not the route's own brand colour. MARTA paints some routes red and some blue,
    // and on this map red and blue already mean "running together" and "spread out".
    const colour = '#d5dde8';

    const drawn = new Set();
    const bounds = L.latLngBounds([]);
    for (const pattern of timetable.patterns) {
        if (pattern.route !== route || !pattern.shape || drawn.has(pattern.shape.id)) continue;
        drawn.add(pattern.shape.id);
        const latLngs = [];
        for (let i = 0; i < pattern.shape.lat.length; i++) latLngs.push([pattern.shape.lat[i], pattern.shape.lon[i]]);
        L.polyline(latLngs, { color: colour, weight: 3, opacity: 0.4, interactive: false }).addTo(routeLayer);
        bounds.extend(latLngs);
    }
    if (fit && bounds.isValid()) {
        fitWhenVisible(bounds.pad(0.08));
        fittedOnce = true;
    }
}

// ---------------------------------------------------------------- loading and polling

async function loadJson(path) {
    const response = await fetch(path);
    if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status);
    return response.json();
}

async function start() {
    setConnection('connecting', 'loading timetable');
    try {
        const [shapesJson, timetableJson] = await Promise.all([
            loadJson('data/shapes.json'), loadJson('data/timetable.json')]);
        timetable = new Timetable(timetableJson, decodeShapes(shapesJson));
        engine = new HeadwayEngine(timetable);
    } catch (error) {
        console.error(error);
        setConnection('down', 'no timetable');
        showNotice('The timetable could not be loaded, so there is nothing to compare buses against. Try reloading.');
        return;
    }

    fillRoutePicker();
    drawRoute(true);

    if (!timetable.covers(agencyClock(Date.now()).dateKey)) {
        showNotice('The timetable this page has is out of date, so most routes will read "cannot say" until it is refreshed.');
    }

    if (!feedUrl) {
        setConnection('down', 'not connected');
        showNotice('This copy of the site has not been pointed at a live feed yet. '
            + 'Set <code>FEED_URL</code> in <code>config.js</code> to your relay address.');
        return;
    }
    poll();
}

let failures = 0;
let pollTimer = null;

async function poll() {
    clearTimeout(pollTimer);
    if (document.hidden) return;        // resumed by the visibilitychange handler below

    let delay = POLL_SECONDS * 1000;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 10000);
    try {
        const response = await fetch(feedUrl, { cache: 'no-store', signal: abort.signal });
        if (!response.ok) throw new Error('feed returned HTTP ' + response.status);
        const feed = decodeVehiclePositions(new Uint8Array(await response.arrayBuffer()));
        snapshot = engine.ingest(feed);
        lastFetchOkAt = Date.now();
        failures = 0;
        render();
        renderFreshness();
    } catch (error) {
        // One bad response must not stop the map. Back off, so a relay that is struggling is not
        // also being hammered by every open tab, and keep showing the last good picture with its
        // true age.
        console.error(error);
        failures++;
        delay = Math.min(60000, POLL_SECONDS * 1000 * Math.pow(2, Math.min(failures, 3)));
        if (!snapshot) setConnection('down', 'offline · retrying');
    } finally {
        clearTimeout(timeout);
    }
    pollTimer = setTimeout(poll, delay);
}

// A hidden tab stops asking. Nobody is looking, and a phone in a pocket should not be spending
// battery and data on a map. Coming back fetches immediately.
document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    map.invalidateSize();
    if (engine && feedUrl) poll();
});

setInterval(() => {
    if (!snapshot) return;
    if (failures > 0 && Date.now() - lastFetchOkAt > 45000) {
        setConnection('down', 'offline · last update ' + ago(snapshot.generatedAtMs) + ' ago');
    } else {
        renderFreshness();
    }
}, 1000);

start();

// ---------------------------------------------------------------- formatting

/** Feet and miles: this is for people standing at a bus stop in Atlanta. */
function distance(metres) {
    const feet = metres * 3.28084;
    if (feet < 1000) return Math.max(50, Math.round(feet / 50) * 50) + ' ft';
    return (metres / 1609.344).toFixed(1) + ' mi';
}

function minutes(seconds) {
    return Math.max(1, Math.round(seconds / 60)) + ' min';
}

function duration(seconds) {
    if (seconds < 60) return seconds + 's';
    const m = Math.floor(seconds / 60);
    return m < 60 ? m + 'm ' + (seconds % 60) + 's' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}

function ago(epochMs) {
    return duration(Math.max(0, Math.round((Date.now() - epochMs) / 1000)));
}

/** Route names and headsigns are third-party text going into innerHTML. Escape them. */
function esc(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
