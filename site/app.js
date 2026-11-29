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
const map = L.map('map', { preferCanvas: true, zoomControl: false }).setView([33.755, -84.39], 11);
// Bottom right, out of the way of the route picker that sits over the map's top-left corner.
L.control.zoom({ position: 'bottomright' }).addTo(map);
// A printed map carries a scale bar. Miles and feet, for the same reason distances are below.
L.control.scale({ position: 'bottomleft', metric: false, imperial: true, maxWidth: 120 }).addTo(map);

L.tileLayer(TILE_URL, {
    maxZoom: 19,
    attribution: TILE_ATTRIBUTION + ' &middot; transit data: MARTA'
}).addTo(map);

const routeLayer = L.layerGroup().addTo(map);
const markers = new Map();          // vehicleId -> L.CircleMarker
const pings = new Map();            // vehicleId -> L.Marker, the ring round a bus in an open problem

// Paper and ink, read from the stylesheet like the status colours, so the map is drawn with the
// same values as everything round it.
const INK = css.getPropertyValue('--ink').trim();
const PAPER = css.getPropertyValue('--paper-lift').trim();
const FAINT = css.getPropertyValue('--ink-3').trim();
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

    // Buses named in an open problem are drawn larger with a ring going out from them: the
    // specific pair, not the whole route.
    const flagged = new Map();      // vehicleId -> the state of the problem it is part of
    for (const alert of snapshot.alerts) {
        for (const id of alert.vehicles) flagged.set(id, alert.status || alert.worstStatus);
    }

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
            // The padding keeps an opened popup clear of the route picker in the top-left corner.
            marker.bindPopup(() => popupHtml(marker.$bus, marker.$info, marker.$stale),
                { autoPanPaddingTopLeft: [12, 68], autoPanPaddingBottomRight: [12, 12] });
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
        // A bus with a verdict is a filled dot outlined in ink. One without is a hollow ring, the
        // way a printed map marks "surveyed, nothing to report" - still findable, never mistaken
        // for a state. The two severe states are larger, so size backs up the colour.
        const severe = status === 'SEVERE_BUNCHING' || status === 'SEVERE_GAPPING';
        const judged = status && status !== 'LAYOVER';
        marker.setStyle({
            color: judged ? INK : FAINT,
            weight: ringed ? 2.25 : 1.5,
            fillColor: judged ? colour : PAPER,
            fillOpacity: judged ? 1 : 0.85,
            radius: ringed ? 7.5 : severe ? 6.5 : judged ? 5.5 : 4.5
        });

        let ping = pings.get(bus.vehicleId);
        if (ringed) {
            const className = 'ping ' + cssClass(flagged.get(bus.vehicleId));
            if (!ping) {
                ping = L.marker(position, {
                    icon: L.divIcon({ className, iconSize: [0, 0] }),
                    interactive: false, keyboard: false
                }).addTo(map);
                ping.$className = className;
                pings.set(bus.vehicleId, ping);
            } else {
                ping.setLatLng(position);
                if (ping.$className !== className) {
                    ping.setIcon(L.divIcon({ className, iconSize: [0, 0] }));
                    ping.$className = className;
                }
            }
        } else if (ping) {
            map.removeLayer(ping);
            pings.delete(bus.vehicleId);
        }
    }

    for (const [id, marker] of markers) {
        if (!seen.has(id)) {
            map.removeLayer(marker);
            markers.delete(id);
        }
    }
    for (const [id, ping] of pings) {
        if (!seen.has(id)) {
            map.removeLayer(ping);
            pings.delete(id);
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
    const rows = [];

    rows.push(row('Route', esc(bus.routeLongName || bus.routeShortName || bus.routeId)));
    if (bus.headsign) rows.push(row('Toward', esc(bus.headsign)));
    if (status) {
        rows.push(row('Status', chip(status)));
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
    return '<div class="pop-title">'
        + (bus.routeShortName ? '<span class="badge">' + esc(bus.routeShortName) + '</span>' : '')
        + 'Bus ' + esc(bus.vehicleId) + '</div>'
        + '<dl class="pop-rows">' + rows.join('') + '</dl>';
}

const row = (key, value) => '<dt>' + key + '</dt><dd>' + value + '</dd>';

/**
 * A state as its glyph and its name. The name stays in ink; the glyph carries the colour, and
 * its two dots sit as far apart as the state says the buses are.
 */
function chip(status) {
    const glyph = status === 'LAYOVER' ? 'none' : cssClass(status);
    return '<span class="chip"><i class="glyph ' + glyph + '"></i>' + esc(LABEL[status] || status) + '</span>';
}

/*
 * The meter under a verdict: how the observed gap compares with the scheduled one.
 *
 * The middle is "exactly as scheduled". The scale is logarithmic and runs from an eighth of the
 * scheduled gap to eight times it, so half and double sit the same distance either side.
 */
const METER_OCTAVES = 3;
const METER_TICKS = [0.25, 0.5, 1.5, 2.5];

function meterPosition(ratio) {
    const octaves = Math.log2(Math.max(1e-6, ratio));
    return 50 + 50 * Math.max(-1, Math.min(1, octaves / METER_OCTAVES));
}

function meter(ratio, status) {
    if (ratio == null || !status) return '';
    const at = meterPosition(ratio);
    const left = Math.min(at, 50);
    const width = Math.max(1.5, Math.abs(at - 50));
    const times = ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1);
    return '<div class="meter ' + cssClass(status) + '" role="img" aria-label="Observed gap is '
        + times + ' times the scheduled gap" title="' + times + '× the scheduled gap">'
        + METER_TICKS.map(t => '<i class="m-tick" style="left:' + meterPosition(t).toFixed(1) + '%"></i>').join('')
        + '<i class="m-fill' + (at < 50 ? ' to-left' : '') + '" style="left:' + (at < 50 ? left : 50).toFixed(1) + '%;width:' + width.toFixed(1) + '%"></i>'
        + '<i class="m-mid"></i></div>';
}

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

    let html = '<h2><span class="key"></span><span class="badge">' + esc(selectedRoute) + '</span><span>'
        + esc(route ? route.longName : '') + '</span></h2>';
    if (!records.length) {
        html += '<div class="rc-dir"><p class="rc-line">No buses are reporting on this route right now.</p></div>';
    }
    for (const record of records) {
        const status = record.vehicleCount >= 2 ? record.status : null;
        const buses = record.vehicleCount + record.layoverVehicles.length;
        html += '<div class="rc-dir">'
            + '<div class="rc-top"><span class="rc-toward">'
            + esc(record.headsign ? 'Toward ' + record.headsign : 'Direction ' + record.directionId)
            + '</span>'
            + (status ? chip(status)
                : '<span class="chip quiet">' + buses + (buses === 1 ? ' bus' : ' buses') + '</span>')
            + '</div>'
            + (status ? meter(record.headwayRatio, status) : '')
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
const alertsHint = document.getElementById('alerts-hint');
const alertsCount = document.getElementById('problems-count');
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
    alertsHint.hidden = !alerts.length;
    set(alertsCount, alerts.length ? alerts.length + ' open' : '');
    alertList.textContent = '';

    for (const alert of alerts) {
        const li = document.createElement('li');
        li.tabIndex = 0;

        const recovering = alert.status !== alert.worstStatus;
        const seconds = durationSeconds(alert);
        const scheduled = alert.scheduledHeadwaySeconds;
        const sep = '<span class="sep">·</span>';
        li.innerHTML =
            '<div class="a-top">'
            + '<span class="badge">' + esc(alert.routeShortName || alert.headwayGroup) + '</span>'
            + '<span class="a-name">' + esc(alert.headsign ? 'toward ' + alert.headsign : alert.routeLongName || '') + '</span>'
            + chip(alert.worstStatus)
            + '</div>'
            + meter(alert.ratio, alert.status || alert.worstStatus)
            + '<div class="a-meta">'
            + (alert.gapMetres != null ? '<b>' + distance(alert.gapMetres) + '</b> apart' : '')
            + (scheduled && alert.ratio != null ? sep + 'about <b>' + minutes(alert.ratio * scheduled) + '</b>, scheduled ' + minutes(scheduled) : '')
            // "at least": this page only knows how long IT has been watching, not when it began.
            + (seconds >= 60 ? sep + 'for at least ' + minutes(seconds) : '')
            + (recovering ? sep + '<span class="a-easing">easing</span>' : '')
            + '</div>';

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
    routesNote: document.getElementById('stat-routes-note'),
    measured: document.getElementById('stat-measured'),
    measuredNote: document.getElementById('stat-measured-note'),
    even: document.getElementById('stat-even'),
    alerts: document.getElementById('stat-alerts'),
    stamp: document.getElementById('stamp')
};
const mix = document.getElementById('mix');
const problemsTile = document.getElementById('tile-problems');
const legendCounts = new Map();
for (const node of document.querySelectorAll('#legend [data-count]')) legendCounts.set(node.dataset.count, node);
let mixSignature = '';

const stampFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit'
});

/** The order the states are drawn in: closest together on the left, furthest apart on the right. */
const MIX_ORDER = ['SEVERE_BUNCHING', 'BUNCHING', 'ON_SCHEDULE', 'GAPPING', 'SEVERE_GAPPING', 'NONE'];

function renderStats() {
    const running = new Set();
    for (const bus of snapshot.vehicles) if (bus.routeShortName) running.add(bus.routeShortName);

    // One count per route-and-direction, by the state it is in at this moment.
    const counts = Object.fromEntries(MIX_ORDER.map(key => [key, 0]));
    for (const route of snapshot.routes) {
        const status = route.vehicleCount >= 2 ? route.status : null;
        counts[status && status in counts ? status : 'NONE']++;
    }
    const directions = snapshot.routes.length;
    const measured = directions - counts.NONE;

    set(stats.buses, snapshot.vehicles.length);
    set(stats.routesNote, 'on ' + running.size + (running.size === 1 ? ' route' : ' routes'));
    set(stats.measured, measured);
    set(stats.measuredNote, 'of ' + directions + ' with buses out');
    set(stats.even, measured ? Math.round(100 * counts.ON_SCHEDULE / measured) + '%' : '–');
    set(stats.alerts, snapshot.alerts.length);
    problemsTile.classList.toggle('hot', snapshot.alerts.length > 0);
    set(stats.stamp, stampFormat.format(new Date(snapshot.generatedAtMs)) + ' ET');

    for (const key of MIX_ORDER) set(legendCounts.get(key), counts[key]);

    // Rebuilt only when a count changes, so a hover tooltip is not torn down every 20 seconds.
    const signature = MIX_ORDER.map(key => counts[key]).join(',');
    if (signature === mixSignature) return;
    mixSignature = signature;
    mix.textContent = '';
    mix.classList.toggle('empty-mix', directions === 0);
    const parts = [];
    for (const key of MIX_ORDER) {
        if (!counts[key]) continue;
        const name = key === 'NONE' ? 'no verdict' : LABEL[key];
        const share = Math.round(100 * counts[key] / directions);
        const segment = document.createElement('i');
        segment.className = key === 'NONE' ? 'none' : cssClass(key);
        segment.style.flex = counts[key] + ' 0 0';
        segment.style.setProperty('--n', parts.length);     // each segment grows in after the last
        segment.title = name + ': ' + counts[key] + ' of ' + directions + ' (' + share + '%)';
        mix.append(segment);
        parts.push(counts[key] + ' ' + name);
    }
    mix.setAttribute('aria-label', 'Directions by state: ' + (parts.join(', ') || 'none reporting'));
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
    // and on this map red and blue already mean "running together" and "spread out". Ink, like
    // every other line on the sheet, on a paper casing so it reads over the streets.
    const colour = INK;

    const drawn = new Set();
    const bounds = L.latLngBounds([]);
    for (const pattern of timetable.patterns) {
        if (pattern.route !== route || !pattern.shape || drawn.has(pattern.shape.id)) continue;
        drawn.add(pattern.shape.id);
        const latLngs = [];
        for (let i = 0; i < pattern.shape.lat.length; i++) latLngs.push([pattern.shape.lat[i], pattern.shape.lon[i]]);
        L.polyline(latLngs, { color: PAPER, weight: 7, opacity: 0.9, interactive: false }).addTo(routeLayer);
        L.polyline(latLngs, { color: colour, weight: 2.5, opacity: 0.85, interactive: false }).addTo(routeLayer);
        bounds.extend(latLngs);
    }
    if (fit && bounds.isValid()) {
        fitWhenVisible(bounds.pad(0.08));
        fittedOnce = true;
    }
}

// ---------------------------------------------------------------- about this project

const about = document.getElementById('about');

/** Opens the sheet at one of its sections. */
function openAbout(section) {
    if (!about.open) {
        about.showModal();
        // Focus the sheet itself, not its first button, so opening it does not light up a control.
        about.focus();
    }
    const target = document.getElementById('sec-' + section);
    if (target) target.scrollIntoView({ block: 'start' });
    else about.scrollTop = 0;
}

for (const button of document.querySelectorAll('[data-about]')) {
    button.addEventListener('click', () => openAbout(button.dataset.about));
}
for (const button of about.querySelectorAll('[data-section]')) {
    button.addEventListener('click', () => {
        document.getElementById('sec-' + button.dataset.section)
            .scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
}
about.querySelector('[data-close]').addEventListener('click', () => about.close());

// A link from elsewhere - the record sheet, an email - can open the note at a section.
if (['summary', 'method', 'data', 'limits'].includes(location.hash.slice(1))) {
    openAbout(location.hash.slice(1));
}
// A click on the dimmed area beside the sheet lands on the dialog element itself.
about.addEventListener('click', event => { if (event.target === about) about.close(); });

/** The facts in the sheet that depend on which timetable this copy of the site was built with. */
function fillFacts() {
    const day = key => new Date(Date.UTC(+key.slice(0, 4), +key.slice(4, 6) - 1, +key.slice(6, 8)))
        .toLocaleDateString('en-US', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
    set(document.getElementById('fact-routes'), timetable.routes.length);
    if (timetable.validFrom && timetable.validTo) {
        set(document.getElementById('fact-valid'), day(timetable.validFrom) + ' to ' + day(timetable.validTo));
    }
    const built = new Date(timetable.generatedAt);
    if (!isNaN(built)) {
        set(document.getElementById('fact-built'), 'was built on '
            + built.toLocaleDateString('en-US', { timeZone: 'America/New_York', day: 'numeric', month: 'short', year: 'numeric' }));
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
    fillFacts();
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
