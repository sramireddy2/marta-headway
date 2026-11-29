package dev.headway.gtfs;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

import java.util.Map;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * The curve answers one question for the hosted site: a trip is this far along its path, so what
 * share of its running time has gone? Each test states a trip whose answer is plain arithmetic.
 */
class TimingCurvesTest {

    private static final int STEPS = TimingCurves.STEPS;

    /** Stops as {sequence, distance, seconds}; a NaN distance is a blank cell in the file. */
    private static TimingCurves.Stops stops(double[]... rows) {
        TimingCurves.Stops stops = new TimingCurves.Stops();
        for (double[] row : rows) {
            stops.add((int) row[0], row[1], (int) row[2]);
        }
        return stops;
    }

    @Test
    @DisplayName("a bus at constant speed has spent half its time at half its distance")
    void constantSpeedIsAStraightLine() {
        double[] curve = stops(
                new double[] {1, 0, 1000}, new double[] {2, 5, 1500}, new double[] {3, 10, 2000})
                .fractions();

        assert curve != null;
        assertThat(curve).hasSize(STEPS + 1);
        for (int i = 0; i <= STEPS; i++) {
            assertThat(curve[i]).isCloseTo((double) i / STEPS, within(1e-9));
        }
    }

    @Test
    @DisplayName("a slow first half shows up as most of the time gone by the midpoint")
    void slowFirstHalf() {
        // 10 km: the first 5 take 900 s, the last 5 take 300 s.
        double[] curve = stops(
                new double[] {1, 0, 0}, new double[] {2, 5, 900}, new double[] {3, 10, 1200})
                .fractions();

        assert curve != null;
        assertThat(curve[STEPS / 2]).isCloseTo(0.75, within(1e-9));
        assertThat(curve[STEPS / 4]).isCloseTo(0.375, within(1e-9));
        assertThat(curve[0]).isZero();
        assertThat(curve[STEPS]).isEqualTo(1.0);
    }

    @Test
    @DisplayName("MARTA's blank distance on a trip's first stop is read as zero")
    void blankFirstDistanceIsTheStart() {
        double[] curve = stops(
                new double[] {1, Double.NaN, 100}, new double[] {2, 4, 300}, new double[] {3, 8, 500})
                .fractions();

        assert curve != null;
        assertThat(curve[STEPS / 2]).isCloseTo(0.5, within(1e-9));
    }

    @Test
    @DisplayName("rows listed out of order are put back in stop order first")
    void rowsOutOfOrder() {
        double[] curve = stops(
                new double[] {3, 10, 1200}, new double[] {1, 0, 0}, new double[] {2, 5, 900})
                .fractions();

        assert curve != null;
        assertThat(curve[STEPS / 2]).isCloseTo(0.75, within(1e-9));
    }

    @Test
    @DisplayName("a trip that cannot say is left out rather than guessed at")
    void unusableTripsGiveNothing() {
        assertThat(stops(new double[] {1, 0, 100}).fractions())
                .as("one stop").isNull();
        assertThat(stops(new double[] {1, 0, 100}, new double[] {2, 5, 100}).fractions())
                .as("no running time").isNull();
        assertThat(stops(new double[] {1, 0, 100}, new double[] {2, 5, 300}, new double[] {3, 4, 500})
                .fractions())
                .as("distances that go backwards are not distances along this path").isNull();
        assertThat(stops(new double[] {1, 0, 100}, new double[] {2, Double.NaN, 300}).fractions())
                .as("only one stop has a distance").isNull();
    }

    @Test
    @DisplayName("a path's curve is the average of its trips, and still runs from 0 to 1")
    void averagesTripsOnTheSamePath() {
        double[] straight = stops(new double[] {1, 0, 0}, new double[] {2, 10, 1000}).fractions();
        double[] slowStart = stops(
                new double[] {1, 0, 0}, new double[] {2, 5, 900}, new double[] {3, 10, 1200})
                .fractions();

        TimingCurves.Averager averager = new TimingCurves.Averager();
        averager.add("P", straight);
        averager.add("P", slowStart);
        averager.add("Q", straight);
        Map<String, double[]> curves = averager.curves();

        assertThat(curves).containsOnlyKeys("P", "Q");
        assertThat(curves.get("P")[STEPS / 2]).isCloseTo((0.5 + 0.75) / 2, within(1e-9));
        assertThat(curves.get("P")[0]).isZero();
        assertThat(curves.get("P")[STEPS]).isEqualTo(1.0);
        assertThat(curves.get("Q")[STEPS / 2]).isCloseTo(0.5, within(1e-9));
    }
}
