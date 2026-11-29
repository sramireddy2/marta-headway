/*
 * Where two paths of the same route run along the same road.
 *
 * Some directions are served by more than one path. Real MARTA examples:
 *
 *   short-turn   route 121: every other bus covers only the last 9 km of a 29 km route
 *   branches     route 89: two branches of about 9 km join one 8.5 km trunk
 *   detour       route 26: two paths identical except for 2.5 km in the middle
 *
 * A bus's position is a distance along ITS OWN path. Two such distances from different paths
 * cannot be subtracted: 9 km along a branch and 13 km along the main path can be the same bus
 * stop. This module finds the stretches the two paths share and carries a position from one
 * path's distances into the other's, which is what makes the gap between those two buses a
 * number that means something.
 *
 * Shapes are { id, lat, lon, dist, length } as everywhere else in core/.
 */

import { project, projectNear } from './geometry.js';

/** Paths closer together than this are the same road. A divided road's two sides are ~25 m apart. */
export const SHARED_METRES = 40;

/** One path is walked in steps of this length when looking for where it follows the other. */
const STEP_METRES = 50;

/** A shared stretch shorter than this is two routes crossing, not two routes sharing a road. */
const MIN_RUN_METRES = 300;

/** How far along the other path consecutive steps may jump and still be the same stretch. */
const MAX_JUMP_METRES = 400;

/** A bus's GPS can sit this far off the road and still be on it (the engine's own limit). */
const BUS_TOLERANCE_METRES = 150;

/** The point a given distance along a shape, as [latitude, longitude]. */
export function pointAt(shape, metres) {
    const d = shape.dist;
    if (metres <= d[0]) return [shape.lat[0], shape.lon[0]];
    const last = d.length - 1;
    if (metres >= d[last]) return [shape.lat[last], shape.lon[last]];
    let low = 0;
    let high = last;
    while (high - low > 1) {
        const mid = (low + high) >>> 1;
        if (d[mid] <= metres) low = mid;
        else high = mid;
    }
    const t = d[high] === d[low] ? 0 : (metres - d[low]) / (d[high] - d[low]);
    return [
        shape.lat[low] + t * (shape.lat[high] - shape.lat[low]),
        shape.lon[low] + t * (shape.lon[high] - shape.lon[low])
    ];
}

/**
 * The stretches where `from` runs along `onto`, in the same direction.
 *
 * Walks `from` in 50 m steps and snaps each step onto `onto`. Consecutive steps that land on
 * `onto`, moving forwards along it, form a run.
 *
 * @returns {Array<{from0: number, from1: number, onto0: number, onto1: number}>} distances in
 *          metres along each shape at the start and end of every shared stretch
 */
export function sharedRuns(from, onto) {
    if (from === onto) return [{ from0: 0, from1: from.length, onto0: 0, onto1: onto.length }];

    const runs = [];
    let run = null;
    let hint = null;
    const close = (finished) => {
        if (finished && finished.from1 - finished.from0 >= MIN_RUN_METRES) runs.push(finished);
    };

    for (let metres = 0; ; metres += STEP_METRES) {
        const at = Math.min(metres, from.length);
        const [latitude, longitude] = pointAt(from, at);

        // The previous step says roughly where this one should land, which keeps a path that
        // passes one place twice from being matched to the wrong pass.
        let p = hint == null ? null : projectNear(onto, latitude, longitude, hint, MAX_JUMP_METRES);
        if (!p || p.crossTrackMetres > SHARED_METRES) p = project(onto, latitude, longitude);

        const on = p.crossTrackMetres <= SHARED_METRES;
        const along = p.distanceAlongRouteMetres;
        if (on && run && along >= run.onto1 - STEP_METRES && along <= run.onto1 + MAX_JUMP_METRES) {
            run.from1 = at;
            if (along > run.onto1) run.onto1 = along;
        } else {
            close(run);
            run = on ? { from0: at, from1: at, onto0: along, onto1: along } : null;
        }
        hint = on ? along : null;

        if (at >= from.length) break;
    }
    close(run);
    return runs;
}

/**
 * Remembers the shared stretches of every pair of paths asked about.
 *
 * Working one pair out costs a few hundred projections; a route has at most a handful of paths
 * and they never change, so each pair is worked out once per page load.
 */
export class SharedPaths {
    constructor() {
        this.cache = new Map();
    }

    runs(from, onto) {
        const key = from.id + '>' + onto.id;
        let runs = this.cache.get(key);
        if (!runs) this.cache.set(key, runs = sharedRuns(from, onto));
        return runs;
    }

    /**
     * Where a bus travelling `from` is, measured along `onto`.
     *
     * @param {object} from the bus's own path
     * @param {object} onto the path to measure along
     * @param {number} distanceMetres the bus's distance along its own path
     * @param {number} latitude the bus's position
     * @param {number} longitude
     * @returns {number|null} metres along `onto`, or null when the bus is on a stretch the two
     *          paths do not share
     */
    carry(from, onto, distanceMetres, latitude, longitude) {
        if (from === onto) return distanceMetres;
        for (const run of this.runs(from, onto)) {
            if (distanceMetres < run.from0 - STEP_METRES || distanceMetres > run.from1 + STEP_METRES) continue;

            const span = run.from1 - run.from0;
            const t = span > 0 ? Math.max(0, Math.min(1, (distanceMetres - run.from0) / span)) : 0;
            const estimate = run.onto0 + t * (run.onto1 - run.onto0);

            // The run says roughly where; the bus's actual position says exactly.
            const p = projectNear(onto, latitude, longitude, estimate, MAX_JUMP_METRES);
            if (p.crossTrackMetres <= BUS_TOLERANCE_METRES) return p.distanceAlongRouteMetres;
        }
        return null;
    }
}
