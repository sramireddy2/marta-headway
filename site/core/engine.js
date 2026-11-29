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
import { computeGaps, compareToSchedule, statusFromRatio, median } from './gaps.js';
import { AlertTracker } from './episodes.js';
import { SharedPaths, pointAt } from './shared.js';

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
    /**
     * @param {import('./timetable.js').Timetable} timetable
     * @param {{trackWindowMs?: number}} [options] trackWindowMs: how much of each bus's recent
     *        track is kept. The live page reads the feed every 20 seconds and keeps a minute. A
     *        replay of archived copies taken two minutes apart needs longer, or every bus would
     *        have a single sighting and look parked.
     */
    constructor(timetable, options = {}) {
        this.timetable = timetable;
        this.trackWindowMs = options.trackWindowMs || TRACK_WINDOW_MS;
        this.vehicles = new Map();      // vehicleId -> state
        this.alerts = new AlertTracker();
        this.sharedPaths = new SharedPaths();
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
        const cutoff = bus.timestampMs - this.trackWindowMs;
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
            if (!group) {
                groups.set(key, group = {
                    pattern: state.pattern, sightings: [], headsigns: new Map(),
                    members: new Map(), paths: new Set()
                });
            }
            group.members.set(vehicleId, state);
            group.paths.add(state.pattern.shape.id);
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

            let gaps = computeGaps(group.sightings, routeLength);
            const scheduled = this.timetable.scheduledFor(key, clock);
            let comparison;
            if (group.paths.size > 1 || (scheduled && scheduled.mixedPaths)) {
                // More than one path: distances along different paths cannot be subtracted, and
                // the timetable has no single frequency. Measure pair by pair instead.
                ({ gaps, comparison } = this.measureSeveralPaths(key, clock, gaps, group.members));
            } else {
                comparison = { ...compareToSchedule(gaps, scheduled), severalPaths: false };
            }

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

    /**
     * Gaps and verdict for a direction whose buses do not all follow one path.
     *
     * The one-path calculation sorts buses by distance and differences neighbours. That falls
     * apart here twice over: a distance along a branch and a distance along the main path are
     * not on the same ruler, and "how often is this route meant to run" has a different answer
     * on the trunk than on a branch. So this works pair by pair:
     *
     *   1. For each bus, find the nearest bus ahead of it on road the two share (see lead).
     *      That is the bus a rider further along that road saw, or will see, just before it.
     *   2. Ask the timetable how often a bus is meant to pass a place both of them pass.
     *   3. Judge the pair against that. The route's verdict is its worst pair, as on any route.
     *
     * Two buses on different branches, neither on the other's path, are in no pair. That is not
     * a hole in the data: no rider anywhere waits for one after the other.
     *
     * @param {object} base computeGaps over the same buses; only its layover verdicts are used,
     *        because those are worked out per bus against that bus's own path
     * @param {Map<string, object>} members vehicleId -> engine state
     */
    measureSeveralPaths(key, clock, base, members) {
        const buses = base.orderedVehicles.map(vehicleId => {
            const state = members.get(vehicleId);
            const shape = state.pattern.shape;
            const distance = state.track[state.track.length - 1].distanceMetres;
            return { vehicleId, shape, distance, latitude: state.bus.latitude, longitude: state.bus.longitude };
        });
        buses.sort((a, b) => a.vehicleId < b.vehicleId ? -1 : a.vehicleId > b.vehicleId ? 1 : 0);

        const pairs = [];
        for (const follower of buses) {
            let best = null;
            for (const leader of buses) {
                if (leader === follower) continue;
                const lead = this.lead(follower, leader);
                if (lead && (best === null || lead.gapMetres < best.gapMetres)) {
                    best = { follower, leader, ...lead };
                }
            }
            if (best) pairs.push(best);
        }

        let worst = null;
        for (const pair of pairs) {
            // The place to ask the timetable about is one both buses pass. The leader's position
            // is, unless the leader has turned off the follower's path - then the follower's is.
            const at = pair.leaderOnFollowersPath ? pair.leader : pair.follower;
            const scheduled = this.scheduledWhere(key, clock, at);
            if (!scheduled || !(scheduled.expectedSpacingMetres > 0)) continue;
            const ratio = pair.gapMetres / scheduled.expectedSpacingMetres;
            if (!worst || ratio < worst.ratio) worst = { pair, scheduled, ratio };
        }

        const gapsMetres = pairs.map(p => p.gapMetres).sort((a, b) => a - b);
        const gaps = {
            vehicleCount: buses.length,
            gapsMetres,
            minGapMetres: gapsMetres.length ? gapsMetres[0] : null,
            medianGapMetres: median(gapsMetres),
            maxGapMetres: gapsMetres.length ? gapsMetres[gapsMetres.length - 1] : null,
            meanGapMetres: gapsMetres.length ? gapsMetres.reduce((a, b) => a + b, 0) / gapsMetres.length : null,
            orderedVehicles: buses.map(b => b.vehicleId),
            // Deliberately empty: with several paths there is no one ruler to place every bus on.
            orderedDistancesMetres: [],
            layoverVehicles: base.layoverVehicles
        };

        const comparison = {
            scheduledHeadwaySeconds: null, expectedSpacingMetres: null, averageSpeedMps: null,
            observedHeadwaySeconds: null, headwayRatio: null, status: null, worstPairVehicles: null,
            worstGapMetres: null, mixedPaths: false, severalPaths: true
        };
        if (worst) {
            comparison.scheduledHeadwaySeconds = worst.scheduled.headwaySeconds;
            comparison.expectedSpacingMetres = worst.scheduled.expectedSpacingMetres;
            comparison.averageSpeedMps = worst.scheduled.averageSpeedMps;
            comparison.worstGapMetres = worst.pair.gapMetres;
            comparison.observedHeadwaySeconds = worst.pair.gapMetres / worst.scheduled.averageSpeedMps;
            comparison.headwayRatio = worst.ratio;
            comparison.status = statusFromRatio(worst.ratio);
            comparison.worstPairVehicles = [worst.pair.follower.vehicleId, worst.pair.leader.vehicleId];
        } else if (buses.length) {
            // Nothing to judge, but a rider still wants to know how often the bus they can see
            // is meant to come.
            const scheduled = this.scheduledWhere(key, clock, buses[0]);
            if (scheduled) {
                comparison.scheduledHeadwaySeconds = scheduled.headwaySeconds;
                comparison.expectedSpacingMetres = scheduled.expectedSpacingMetres;
                comparison.averageSpeedMps = scheduled.averageSpeedMps;
            }
        }
        return { gaps, comparison };
    }

    /**
     * Is `leader` ahead of `follower` on road they share, and by how much?
     *
     * There are two rulers to measure with, and either is enough:
     *
     *   the follower's path, if the leader is on it. A bus still on its branch, behind one that
     *     is already on the trunk the branch joins.
     *   the leader's path, if the follower is on it. A bus on the trunk, behind one that has
     *     since turned off onto its own branch: riders further along the trunk watched that one
     *     go by and are waiting for this one.
     *
     * Where both apply - two buses on the same stretch - they measure the same road and differ
     * only by GPS noise and by how the two paths were drawn, so the answer is their average.
     * Averaging also guarantees the two buses never disagree about who is in front: asked the
     * other way round this returns exactly the negative, so a pair is counted once, not twice
     * and not zero times. Buses exactly level are ordered by vehicle id.
     *
     * @returns {{gapMetres: number, leaderOnFollowersPath: boolean}|null}
     */
    lead(follower, leader) {
        const onFollowers = this.ahead(follower, leader);
        let onLeaders = null;
        if (follower.shape === leader.shape) {
            onLeaders = onFollowers;
        } else {
            const reverse = this.ahead(leader, follower);
            if (reverse !== null) onLeaders = -reverse;
        }
        if (onFollowers === null && onLeaders === null) return null;

        const gap = onFollowers === null ? onLeaders
            : onLeaders === null ? onFollowers
            : (onFollowers + onLeaders) / 2;
        if (gap < 0 || (gap === 0 && !(leader.vehicleId > follower.vehicleId))) return null;
        return { gapMetres: gap, leaderOnFollowersPath: onFollowers !== null };
    }

    /**
     * The timetable at the place where a bus is.
     *
     * Each path is asked where that place lies along it by carrying the bus's position over, the
     * same way two buses are compared. Simply taking each path's nearest point is not good
     * enough: MARTA's route 140 has a path that runs down one street twice, and the nearest
     * point can be the other pass, minutes of running time away, which turned a bus every 40
     * minutes into "a bus every 4 minutes".
     */
    scheduledWhere(key, clock, bus) {
        const [latitude, longitude] = pointAt(bus.shape, bus.distance);
        return this.timetable.scheduledAt(key, clock, latitude, longitude,
            shape => this.sharedPaths.carry(bus.shape, shape, bus.distance, latitude, longitude));
    }

    /** Where `other` is on `bus`'s path, minus where `bus` is. Null off the shared stretches. */
    ahead(bus, other) {
        const position = this.sharedPaths.carry(other.shape, bus.shape, other.distance,
            other.latitude, other.longitude);
        return position === null ? null : position - bus.distance;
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
