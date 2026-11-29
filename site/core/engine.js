/*
 * Turns successive copies of the live feed into "what is true right now".
 *
 * This one class does, in a browser tab, what the full version of the project spreads across a
 * Kafka topic, a Spark job and a Spring Boot service:
 *
 *   feed  ->  resolve each bus against the timetable  ->  snap it onto its route
 *         ->  group by route and direction            ->  measure gaps
 *         ->  compare against the schedule            ->  open / absorb / close alerts
 *
 * That is affordable because the problem is small - a few hundred buses, four updates a minute -
 * and it is what lets the hosted site run with no server at all.
 *
 * No DOM, no fetch, no clock: ingest() is given the decoded feed and returns a snapshot, so the
 * whole pipeline runs under `node --test` against recorded feeds.
 */

import { project, projectNear } from './geometry.js';
import { agencyClock } from './timetable.js';
import { computeGaps, compareToSchedule } from './gaps.js';
import { AlertTracker } from './episodes.js';

/** Beyond this the bus is not on the route it is signed for - usually deadheading to a garage. */
export const MAX_CROSS_TRACK_METRES = 150.0;

/** How much of each bus's recent track is kept, to tell "parked" from "moving". */
export const TRACK_WINDOW_MS = 60_000;

/**
 * A bus counts towards its route's gaps only if its GPS fix is this recent.
 *
 * Measured on the live feed: a bus's own timestamp is typically 9 seconds behind the feed's and
 * 16 seconds at the 90th percentile, but the feed also keeps listing buses that last reported 15
 * or 20 minutes ago. Where such a bus "is" says nothing about where it is now, and treating it as
 * current would invent a bunch or hide a hole. Ninety seconds keeps every bus that is really
 * reporting and drops the ones that are not.
 */
export const FRESH_MS = 90_000;

/** A bus that has not reported for this long is removed from the map entirely. */
export const VEHICLE_TTL_MS = 5 * 60_000;

/** An alert is closed once its route has gone this long without a problem reading. */
export const ALERT_LINGER_MS = 3 * 60_000;

/** The fastest a bus could plausibly travel between two fixes, for sizing the search window. */
const MAX_SPEED_MPS = 30;
const MIN_HINT_WINDOW_METRES = 400;

export class HeadwayEngine {
    /** @param {import('./timetable.js').Timetable} timetable */
    constructor(timetable) {
        this.timetable = timetable;
        this.vehicles = new Map();      // vehicleId -> state
        this.alerts = new AlertTracker();
        this.sequence = 0;
        this.lastFeedTimestampMs = 0;
        this.snapshot = null;
    }

    /**
     * Applies one decoded feed and returns the resulting snapshot.
     *
     * Idempotent: a reading replaces what is held only if it is strictly newer, so the same feed
     * delivered twice - which is about half of all polls - leaves everything exactly as it was.
     *
     * @param {{timestampMs: number, vehicles: Array}} feed from decodeVehiclePositions
     */
    ingest(feed) {
        let newestFix = 0;
        let changed = false;

        for (const bus of feed.vehicles) {
            if (bus.timestampMs > newestFix) newestFix = bus.timestampMs;
            const existing = this.vehicles.get(bus.vehicleId);
            if (existing && bus.timestampMs <= existing.bus.timestampMs) continue;
            this.vehicles.set(bus.vehicleId, this.place(bus, existing));
            changed = true;
        }

        // Event time, not the reader's clock: a laptop whose clock is four minutes off must not
        // decide which buses are stale.
        const now = feed.timestampMs > 0 ? feed.timestampMs : newestFix;
        if (!changed && now <= this.lastFeedTimestampMs && this.snapshot) {
            return this.snapshot;
        }
        this.lastFeedTimestampMs = Math.max(now, this.lastFeedTimestampMs);

        for (const [id, state] of this.vehicles) {
            if (state.bus.timestampMs < now - VEHICLE_TTL_MS) this.vehicles.delete(id);
        }

        const routes = this.measure(now);
        for (const route of routes) {
            if (route.vehicleCount >= 2) this.alerts.observe(route);
        }
        this.alerts.sweep(now, ALERT_LINGER_MS);

        this.snapshot = {
            generatedAtMs: now,
            sequence: ++this.sequence,
            routes,
            alerts: this.alerts.openEpisodes(),
            vehicles: [...this.vehicles.values()].map(describe)
        };
        return this.snapshot;
    }

    /** Resolves one reading against the timetable and snaps it onto its route. */
    place(bus, existing) {
        const pattern = this.timetable.resolve(bus.tripId);
        const route = pattern ? pattern.route : this.timetable.routeFor(bus.routeId);
        const state = { bus, route, pattern: null, track: [], offRoute: false };
        if (!pattern) return state;

        const sameTrip = existing && existing.pattern === pattern && existing.track.length;
        let projection = null;
        if (sameTrip) {
            // The bus's own last position narrows the search to the stretch it can have reached.
            // That removes the wrong answer on routes that pass one place twice.
            const last = existing.track[existing.track.length - 1];
            const elapsedSeconds = Math.max(0, (bus.timestampMs - last.timestampMs) / 1000);
            const window = Math.max(MIN_HINT_WINDOW_METRES, elapsedSeconds * MAX_SPEED_MPS);
            projection = projectNear(pattern.shape, bus.latitude, bus.longitude,
                last.distanceMetres, window);
            // A hint that leads somewhere implausible was a bad hint. Start again from scratch.
            if (projection.crossTrackMetres > MAX_CROSS_TRACK_METRES) projection = null;
        }
        if (!projection) projection = project(pattern.shape, bus.latitude, bus.longitude);

        state.pattern = pattern;
        if (projection.crossTrackMetres > MAX_CROSS_TRACK_METRES) {
            state.offRoute = true;
            return state;
        }

        const sighting = { distanceMetres: projection.distanceAlongRouteMetres, timestampMs: bus.timestampMs };
        const cutoff = bus.timestampMs - TRACK_WINDOW_MS;
        state.track = sameTrip ? existing.track.filter(s => s.timestampMs >= cutoff) : [];
        state.track.push(sighting);
        return state;
    }

    /** One record per route-and-direction that has at least one bus reporting. */
    measure(now) {
        const groups = new Map();       // group -> { pattern, sightings, headsigns }
        for (const [vehicleId, state] of this.vehicles) {
            if (!state.pattern || !state.track.length) continue;
            if (state.bus.timestampMs < now - FRESH_MS) continue;

            const key = state.pattern.group;
            let group = groups.get(key);
            if (!group) groups.set(key, group = { pattern: state.pattern, sightings: [], headsigns: new Map() });
            for (const s of state.track) {
                group.sightings.push({
                    vehicleId,
                    distanceMetres: s.distanceMetres,
                    timestampMs: s.timestampMs,
                    shapeLengthMetres: state.pattern.shape.length
                });
            }
            const headsign = state.pattern.headsign;
            if (headsign) group.headsigns.set(headsign, (group.headsigns.get(headsign) || 0) + 1);
        }

        const clock = agencyClock(now);
        const routes = [];
        for (const [key, group] of groups) {
            let routeLength = 0;
            for (const s of group.sightings) routeLength = Math.max(routeLength, s.shapeLengthMetres);

            const gaps = computeGaps(group.sightings, routeLength);
            const comparison = compareToSchedule(gaps, this.timetable.scheduledFor(key, clock));

            routes.push({
                observedAtMs: now,
                headwayGroup: key,
                routeShortName: group.pattern.route.shortName,
                routeLongName: group.pattern.route.longName,
                directionId: group.pattern.directionId,
                headsign: mostCommon(group.headsigns),
                routeLengthMetres: routeLength,
                ...gaps,
                ...comparison
            });
        }
        routes.sort((a, b) => a.headwayGroup < b.headwayGroup ? -1 : a.headwayGroup > b.headwayGroup ? 1 : 0);
        return routes;
    }
}

function describe(state) {
    return {
        ...state.bus,
        routeShortName: state.route ? state.route.shortName : null,
        routeLongName: state.route ? state.route.longName : null,
        headwayGroup: state.pattern ? state.pattern.group : null,
        headsign: state.pattern ? state.pattern.headsign : null,
        shapeId: state.pattern ? state.pattern.shape.id : null,
        offRoute: state.offRoute
    };
}

function mostCommon(counts) {
    let best = null;
    let bestCount = 0;
    for (const [value, count] of counts) {
        if (count > bestCount) { best = value; bestCount = count; }
    }
    return best;
}
