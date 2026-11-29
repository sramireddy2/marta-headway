/*
 * The headway calculation itself: deduplicate, order, difference, classify.
 *
 * A port of dev.headway.stream.HeadwayGaps and dev.headway.gtfs.HeadwayStatus. Plain functions
 * over plain values, so they can be tested with `node --test` and no browser.
 */

/** A vehicle that moved less than this within the window counts as stationary. GPS jitters. */
export const STATIONARY_THRESHOLD_METRES = 25.0;

/** How close to either end of the route counts as being at a terminal. */
export const TERMINAL_ZONE_METRES = 250.0;

export const SEVERE_BUNCHING_RATIO = 0.25;
export const BUNCHING_RATIO = 0.50;
export const GAPPING_RATIO = 1.50;
export const SEVERE_GAPPING_RATIO = 2.50;

/** Classifies a ratio of observed spacing to scheduled spacing. */
export function statusFromRatio(ratio) {
    if (ratio <= SEVERE_BUNCHING_RATIO) return 'SEVERE_BUNCHING';
    if (ratio <= BUNCHING_RATIO) return 'BUNCHING';
    if (ratio >= SEVERE_GAPPING_RATIO) return 'SEVERE_GAPPING';
    if (ratio >= GAPPING_RATIO) return 'GAPPING';
    return 'ON_SCHEDULE';
}

export function isAlertable(status) {
    return status === 'SEVERE_BUNCHING' || status === 'BUNCHING'
        || status === 'GAPPING' || status === 'SEVERE_GAPPING';
}

/** 2 for the severe statuses, 1 for the ordinary ones, 0 for everything that is not a problem. */
export function severity(status) {
    if (status === 'SEVERE_BUNCHING' || status === 'SEVERE_GAPPING') return 2;
    if (status === 'BUNCHING' || status === 'GAPPING') return 1;
    return 0;
}

/**
 * Is this vehicle parked at a terminal rather than running the route?
 *
 * Both conditions are required. Stationary anywhere would exclude buses stuck at a red light,
 * which is how bunching starts; near a terminal but moving is a bus starting or finishing its run.
 */
export function isLayover(movementMetres, distanceMetres, routeLengthMetres) {
    const stationary = movementMetres < STATIONARY_THRESHOLD_METRES;
    const atEnd = distanceMetres <= TERMINAL_ZONE_METRES
        || distanceMetres >= routeLengthMetres - TERMINAL_ZONE_METRES;
    return stationary && atEnd;
}

/**
 * Turns a window's worth of sightings into the gaps between consecutive buses.
 *
 * In an order that matters:
 *   0. measure how far each bus moved, before anything is thrown away
 *   1. keep only the newest reading per bus - otherwise a bus is measured against ITSELF a few
 *      seconds earlier and the whole city reads as severely bunched
 *   2. drop buses parked at a terminal
 *   3. order by distance along the route, the only order in which "consecutive" means anything
 *   4. difference neighbours
 *
 * One difference from the Java: the terminal check uses each bus's OWN path length when the
 * sighting carries one. Short-turn trips share a route and direction with full-length ones, and a
 * bus parked at the end of a short path is nowhere near the end of the long one.
 *
 * @param {Array<{vehicleId: string, distanceMetres: number, timestampMs: number, shapeLengthMetres?: number}>} sightings
 * @param {number} routeLengthMetres fallback path length; NaN skips the terminal check
 */
export function computeGaps(sightings, routeLengthMetres = NaN) {
    const empty = {
        vehicleCount: 0, gapsMetres: [], minGapMetres: null, medianGapMetres: null,
        maxGapMetres: null, meanGapMetres: null, orderedVehicles: [], orderedDistancesMetres: [],
        layoverVehicles: []
    };
    if (!sightings || !sightings.length) return empty;

    const extent = new Map();       // vehicleId -> [min, max]
    for (const s of sightings) {
        const range = extent.get(s.vehicleId);
        if (!range) extent.set(s.vehicleId, [s.distanceMetres, s.distanceMetres]);
        else {
            if (s.distanceMetres < range[0]) range[0] = s.distanceMetres;
            if (s.distanceMetres > range[1]) range[1] = s.distanceMetres;
        }
    }

    // Strictly newer wins, so equal timestamps keep the first seen and a replay gives one answer.
    const newest = new Map();
    for (const s of sightings) {
        const previous = newest.get(s.vehicleId);
        if (!previous || s.timestampMs > previous.timestampMs) newest.set(s.vehicleId, s);
    }

    const layoverVehicles = [];
    for (const [vehicleId, s] of [...newest]) {
        const length = s.shapeLengthMetres > 0 ? s.shapeLengthMetres : routeLengthMetres;
        if (!(length > 0)) continue;
        const range = extent.get(vehicleId);
        if (isLayover(range[1] - range[0], s.distanceMetres, length)) {
            layoverVehicles.push(vehicleId);
            newest.delete(vehicleId);
        }
    }

    // Vehicle id breaks ties, so two buses at an identical distance order the same way every time.
    const ordered = [...newest.values()].sort((a, b) =>
        a.distanceMetres - b.distanceMetres || compareText(a.vehicleId, b.vehicleId));

    const orderedVehicles = ordered.map(s => s.vehicleId);
    const orderedDistancesMetres = ordered.map(s => s.distanceMetres);
    const gapsMetres = [];
    for (let i = 1; i < ordered.length; i++) {
        gapsMetres.push(orderedDistancesMetres[i] - orderedDistancesMetres[i - 1]);
    }

    layoverVehicles.sort(compareText);
    return {
        vehicleCount: ordered.length,
        gapsMetres,
        minGapMetres: gapsMetres.length ? Math.min(...gapsMetres) : null,
        medianGapMetres: median(gapsMetres),
        maxGapMetres: gapsMetres.length ? Math.max(...gapsMetres) : null,
        meanGapMetres: gapsMetres.length ? gapsMetres.reduce((a, b) => a + b, 0) / gapsMetres.length : null,
        orderedVehicles,
        orderedDistancesMetres,
        layoverVehicles
    };
}

/** Middle value, or the mean of the middle two for an even count. Null for no values. */
export function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Compares the tightest gap on a route against what the timetable implies.
 *
 * The tightest gap is the one that matters: one bunched pair is a problem even when every other
 * pair on the route is perfectly spaced.
 *
 * @param {object} gaps a computeGaps result
 * @param {object|null} scheduled a Timetable.scheduledFor result
 */
export function compareToSchedule(gaps, scheduled) {
    const out = {
        scheduledHeadwaySeconds: null, expectedSpacingMetres: null, averageSpeedMps: null,
        observedHeadwaySeconds: null, headwayRatio: null, status: null, worstPairVehicles: null,
        worstGapMetres: null, mixedPaths: false
    };
    if (!scheduled) return out;

    // More than one path in this direction: the scheduled figure is not trustworthy (see
    // Timetable.scheduledFor), so no number is reported and no verdict is given. Saying "cannot
    // say" about a busy route is a loss; announcing a gap that is not there is worse.
    if (scheduled.mixedPaths) {
        out.mixedPaths = true;
        return out;
    }

    // The timetable's side is reported even when there is no gap to judge - a route with one bus
    // out still has a scheduled frequency, and a rider looking at that route wants to know it.
    out.scheduledHeadwaySeconds = scheduled.headwaySeconds;
    out.averageSpeedMps = scheduled.averageSpeedMps;
    out.expectedSpacingMetres = scheduled.expectedSpacingMetres;
    if (!gaps.gapsMetres.length) return out;

    const worstGap = gaps.minGapMetres;
    out.observedHeadwaySeconds = worstGap / scheduled.averageSpeedMps;
    if (!(scheduled.expectedSpacingMetres > 0)) return out;

    out.worstGapMetres = worstGap;
    out.headwayRatio = worstGap / scheduled.expectedSpacingMetres;
    out.status = statusFromRatio(out.headwayRatio);
    const index = gaps.gapsMetres.indexOf(worstGap);
    if (index >= 0 && index + 1 < gaps.orderedVehicles.length) {
        out.worstPairVehicles = [gaps.orderedVehicles[index], gaps.orderedVehicles[index + 1]];
    }
    return out;
}

/** Code-unit ordering, the same as Java's String.compareTo - not locale collation. */
function compareText(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
