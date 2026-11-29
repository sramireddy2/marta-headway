package dev.headway.gtfs;

import java.util.ArrayDeque;
import java.util.Deque;

/**
 * Thins a route's polyline for shipping to a browser, without moving it.
 *
 * <p>MARTA's {@code shapes.txt} carries a point every few metres along a straight road, which is
 * more than any calculation here needs: the path between two points 300 m apart on a straight
 * street is fully described by those two points. The static site has to download every shape to a
 * phone, so the redundant ones are dropped first.
 *
 * <p>This is Douglas-Peucker: keep the two ends, find the intermediate point furthest from the
 * straight line between them, and keep it only if it is further than the tolerance - then repeat
 * on each half. Every discarded point is therefore within the tolerance of the simplified path,
 * which is a guarantee, not an average.
 *
 * <h2>What makes this safe for headways</h2>
 *
 * The gap between two buses is a difference of distances along the route, so the thing that must
 * not drift is distance, not just position. Kept points carry the agency's own cumulative distance
 * unchanged, so the error is confined to interpolation inside one simplified segment and cannot
 * accumulate along the route. {@code ShapeSimplifierTest} measures it rather than assuming it.
 *
 * <p>Out-and-back spurs survive because the tip of a spur is far from the chord joining its two
 * ends, however close those ends are to each other.
 */
public final class ShapeSimplifier {

    private static final double METRES_PER_DEGREE_LAT = 111_195.08;

    private ShapeSimplifier() {}

    /** A copy of {@code shape} with every point within {@code toleranceMetres} of the result. */
    public static RouteShape simplify(RouteShape shape, double toleranceMetres) {
        int n = shape.pointCount();
        boolean[] keep = new boolean[n];
        keep[0] = true;
        keep[n - 1] = true;

        // One cosine for the whole shape: over a single bus route the latitude barely changes.
        double metresPerDegreeLon =
                METRES_PER_DEGREE_LAT * Math.cos(Math.toRadians(shape.latitudeAt(n / 2)));
        double toleranceSq = toleranceMetres * toleranceMetres;

        // Explicit stack, not recursion. A 5,000-point shape that happens to split one point at a
        // time would otherwise recurse 5,000 deep.
        Deque<int[]> pending = new ArrayDeque<>();
        pending.push(new int[] {0, n - 1});
        while (!pending.isEmpty()) {
            int[] range = pending.pop();
            int first = range[0];
            int last = range[1];
            if (last - first < 2) {
                continue;
            }

            double ax = shape.longitudeAt(first) * metresPerDegreeLon;
            double ay = shape.latitudeAt(first) * METRES_PER_DEGREE_LAT;
            double dx = shape.longitudeAt(last) * metresPerDegreeLon - ax;
            double dy = shape.latitudeAt(last) * METRES_PER_DEGREE_LAT - ay;
            double lengthSq = dx * dx + dy * dy;

            double worstSq = -1;
            int worst = -1;
            for (int i = first + 1; i < last; i++) {
                double px = shape.longitudeAt(i) * metresPerDegreeLon - ax;
                double py = shape.latitudeAt(i) * METRES_PER_DEGREE_LAT - ay;
                // Distance to the segment, not the infinite line. When the two ends coincide - a
                // loop closing on itself - this degrades to distance from that single point, which
                // is exactly what keeps the far side of the loop.
                double t = lengthSq == 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSq));
                double ex = px - t * dx;
                double ey = py - t * dy;
                double distanceSq = ex * ex + ey * ey;
                if (distanceSq > worstSq) {
                    worstSq = distanceSq;
                    worst = i;
                }
            }

            if (worst >= 0 && worstSq > toleranceSq) {
                keep[worst] = true;
                pending.push(new int[] {first, worst});
                pending.push(new int[] {worst, last});
            }
        }

        int kept = 0;
        for (boolean k : keep) {
            if (k) {
                kept++;
            }
        }
        double[] lat = new double[kept];
        double[] lon = new double[kept];
        double[] metres = new double[kept];
        for (int i = 0, j = 0; i < n; i++) {
            if (keep[i]) {
                lat[j] = shape.latitudeAt(i);
                lon[j] = shape.longitudeAt(i);
                metres[j] = shape.distanceAt(i);
                j++;
            }
        }
        return new RouteShape(shape.shapeId(), lat, lon, metres);
    }
}
