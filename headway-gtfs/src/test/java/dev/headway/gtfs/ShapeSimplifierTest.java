package dev.headway.gtfs;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * The simplified shape is what the hosted site measures every bus against, so the property that
 * matters is not "fewer points" but "the same answers". Each test projects the <em>original</em>
 * points onto the simplified path and checks how far the result moved.
 */
class ShapeSimplifierTest {

    private static final double BASE_LAT = 33.750000;
    private static final double BASE_LON = -84.390000;
    private static final double M_PER_DEG_LAT = 111_195.08;
    private static final double M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos(Math.toRadians(BASE_LAT));

    /** Builds a shape from local east/north metres, with true cumulative distance. */
    private static RouteShape shapeOfMetres(double[][] eastNorth) {
        int n = eastNorth.length;
        double[] lat = new double[n];
        double[] lon = new double[n];
        double[] dist = new double[n];
        for (int i = 0; i < n; i++) {
            lon[i] = BASE_LON + eastNorth[i][0] / M_PER_DEG_LON;
            lat[i] = BASE_LAT + eastNorth[i][1] / M_PER_DEG_LAT;
            if (i > 0) {
                dist[i] = dist[i - 1] + Math.hypot(eastNorth[i][0] - eastNorth[i - 1][0],
                        eastNorth[i][1] - eastNorth[i - 1][1]);
            }
        }
        return new RouteShape("TEST", lat, lon, dist);
    }

    @Test
    @DisplayName("a dead-straight road collapses to its two ends")
    void straightLineKeepsOnlyEndpoints() {
        double[][] points = new double[200][];
        for (int i = 0; i < points.length; i++) {
            points[i] = new double[] {0, i * 10.0};
        }
        RouteShape thin = ShapeSimplifier.simplify(shapeOfMetres(points), 2.5);

        assertThat(thin.pointCount()).isEqualTo(2);
        assertThat(thin.lengthMetres()).isCloseTo(1990.0, within(0.001));
    }

    @Test
    @DisplayName("a right-angle corner is kept, and its distance is the agency's, not a recomputed one")
    void cornerSurvives() {
        double[][] points = new double[41][];
        for (int i = 0; i <= 20; i++) {
            points[i] = new double[] {0, i * 25.0};                 // 500 m north
        }
        for (int i = 1; i <= 20; i++) {
            points[20 + i] = new double[] {i * 25.0, 500.0};        // then 500 m east
        }
        RouteShape thin = ShapeSimplifier.simplify(shapeOfMetres(points), 2.5);

        assertThat(thin.pointCount()).isEqualTo(3);
        assertThat(thin.distanceAt(1)).isCloseTo(500.0, within(0.001));
        assertThat(thin.lengthMetres()).isCloseTo(1000.0, within(0.001));
    }

    @Test
    @DisplayName("an out-and-back spur is not flattened even though it ends where it began")
    void spurSurvives() {
        // North 300 m, then 80 m east down a side street and straight back, then north again.
        double[][] points = {
            {0, 0}, {0, 100}, {0, 200}, {0, 300},
            {40, 300}, {80, 300}, {40, 300}, {0, 300},
            {0, 400}, {0, 500}, {0, 600}
        };
        RouteShape original = shapeOfMetres(points);
        RouteShape thin = ShapeSimplifier.simplify(original, 2.5);

        // The spur adds 160 m of travel. Losing it would shorten the route by exactly that.
        assertThat(thin.lengthMetres()).isCloseTo(760.0, within(0.001));
        ShapeProjection tip = ShapeProjector.projectNear(thin,
                original.latitudeAt(5), original.longitudeAt(5), 380.0, 60.0);
        assertThat(tip.crossTrackMetres()).isLessThan(0.5);
        assertThat(tip.distanceAlongRouteMetres()).isCloseTo(380.0, within(0.5));
    }

    @Test
    @DisplayName("on a curve, every original point still projects to within tolerance and to nearly"
            + " the same distance along the route")
    void curveStaysWithinTolerance() {
        // A quarter circle of radius 400 m sampled every ~3.5 m: the worst case for thinning,
        // because no stretch of it is actually straight.
        int n = 180;
        double radius = 400.0;
        double[][] points = new double[n + 1][];
        for (int i = 0; i <= n; i++) {
            double angle = (Math.PI / 2) * i / n;
            points[i] = new double[] {radius * Math.sin(angle), radius * (1 - Math.cos(angle))};
        }
        RouteShape original = shapeOfMetres(points);
        double tolerance = 2.5;
        RouteShape thin = ShapeSimplifier.simplify(original, tolerance);

        assertThat(thin.pointCount()).isLessThan(original.pointCount() / 4);

        double worstCross = 0;
        double worstAlong = 0;
        for (int i = 0; i < original.pointCount(); i++) {
            ShapeProjection p = ShapeProjector.projectNear(thin,
                    original.latitudeAt(i), original.longitudeAt(i), original.distanceAt(i), 100.0);
            worstCross = Math.max(worstCross, p.crossTrackMetres());
            worstAlong = Math.max(worstAlong,
                    Math.abs(p.distanceAlongRouteMetres() - original.distanceAt(i)));
        }
        assertThat(worstCross).isLessThanOrEqualTo(tolerance + 0.01);
        // Far smaller than a bus is long, against gaps measured in hundreds of metres.
        assertThat(worstAlong).isLessThan(1.0);
    }

    @Test
    @DisplayName("a two-point shape is returned intact")
    void minimalShape() {
        RouteShape thin = ShapeSimplifier.simplify(shapeOfMetres(new double[][] {{0, 0}, {0, 50}}), 2.5);
        assertThat(thin.pointCount()).isEqualTo(2);
    }
}
