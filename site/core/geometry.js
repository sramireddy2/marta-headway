/*
 * Snaps a GPS point onto a route's path and reports how far along it is.
 *
 * A line-for-line port of dev.headway.gtfs.ShapeProjector; the reasoning lives in that class and
 * is not repeated here. The short version: two buses are compared by distance ALONG the road, so
 * each is first projected onto the route's polyline, in a local east-north plane in metres centred
 * on the bus, and the answer interpolates the agency's own cumulative distances.
 *
 * A shape is { id, lat: Float64Array, lon: Float64Array, dist: Float64Array, length }.
 */

/** Metres per degree of latitude: 2 * PI * R / 360 for the IUGG mean radius. */
const METRES_PER_DEGREE_LAT = 111195.08;

/** Snaps a point onto the whole shape. Ambiguous where a route passes the same place twice. */
export function project(shape, latitude, longitude) {
    return scan(shape, latitude, longitude, 0, shape.lat.length - 2);
}

/**
 * Snaps a point, considering only the part of the route near a previous known position.
 *
 * This is what makes loops and out-and-back streets safe: a bus that was 8 km along a moment ago
 * is still near 8 km, so the other pass through the same intersection is never considered.
 */
export function projectNear(shape, latitude, longitude, hintMetres, windowMetres) {
    const n = shape.lat.length;
    const first = firstSegmentAtOrAfter(shape, hintMetres - windowMetres);
    const last = lastSegmentStartingBefore(shape, hintMetres + windowMetres);
    if (first > last || first > n - 2) {
        return project(shape, latitude, longitude);
    }
    return scan(shape, latitude, longitude, first, Math.min(last, n - 2));
}

function scan(shape, latitude, longitude, fromSegment, toSegment) {
    const { lat, lon, dist } = shape;
    if (lat.length < 2) throw new Error('shape ' + shape.id + ' has no segments');

    // One cosine for the whole scan; over a single route the latitude barely changes.
    const metresPerDegreeLon = METRES_PER_DEGREE_LAT * Math.cos(latitude * Math.PI / 180);

    let bestDistanceSq = Infinity;
    let bestSegment = fromSegment;
    let bestT = 0;

    // Metres relative to the query point, so the point is the origin and the distance to a
    // candidate is just the candidate's length.
    let ax = (lon[fromSegment] - longitude) * metresPerDegreeLon;
    let ay = (lat[fromSegment] - latitude) * METRES_PER_DEGREE_LAT;

    for (let i = fromSegment; i <= toSegment; i++) {
        const bx = (lon[i + 1] - longitude) * metresPerDegreeLon;
        const by = (lat[i + 1] - latitude) * METRES_PER_DEGREE_LAT;
        const dx = bx - ax;
        const dy = by - ay;
        const lengthSq = dx * dx + dy * dy;

        // Fraction along the segment of the foot of the perpendicular, clamped so the bus lands
        // on the road and not on an imaginary extension of it past a bend.
        let t = lengthSq === 0 ? 0 : -(ax * dx + ay * dy) / lengthSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;

        const cx = ax + t * dx;
        const cy = ay + t * dy;
        const distanceSq = cx * cx + cy * cy;
        if (distanceSq < bestDistanceSq) {
            bestDistanceSq = distanceSq;
            bestSegment = i;
            bestT = t;
        }
        ax = bx;
        ay = by;
    }

    const i = bestSegment;
    return {
        distanceAlongRouteMetres: dist[i] + bestT * (dist[i + 1] - dist[i]),
        crossTrackMetres: Math.sqrt(bestDistanceSq),
        segmentIndex: i,
        snappedLatitude: lat[i] + bestT * (lat[i + 1] - lat[i]),
        snappedLongitude: lon[i] + bestT * (lon[i + 1] - lon[i])
    };
}

/** Index of the first segment whose far end reaches `metres`. */
function firstSegmentAtOrAfter(shape, metres) {
    let low = 0;
    let high = shape.dist.length - 1;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (shape.dist[mid + 1] < metres) low = mid + 1;
        else high = mid;
    }
    return low;
}

/** Index of the last segment that begins before `metres`. */
function lastSegmentStartingBefore(shape, metres) {
    let low = 0;
    let high = shape.dist.length - 2;
    while (low < high) {
        const mid = (low + high + 1) >>> 1;
        if (shape.dist[mid] <= metres) low = mid;
        else high = mid - 1;
    }
    return low;
}
