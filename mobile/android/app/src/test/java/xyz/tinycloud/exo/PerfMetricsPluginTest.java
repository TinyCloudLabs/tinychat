package xyz.tinycloud.exo;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class PerfMetricsPluginTest {
    @Test public void reportsFullyDrawnAtMostOnce() {
        AtomicBoolean flag = new AtomicBoolean(false);
        AtomicInteger calls = new AtomicInteger(0);

        assertTrue(PerfMetricsPlugin.reportOnce(flag, calls::incrementAndGet));
        assertFalse(PerfMetricsPlugin.reportOnce(flag, calls::incrementAndGet));
        assertEquals(1, calls.get());
    }

    @Test public void handlesSecurityAndStateExceptionsWithoutThrowing() {
        AtomicBoolean secFlag = new AtomicBoolean(false);
        assertFalse(PerfMetricsPlugin.reportOnce(secFlag, () -> {
            throw new SecurityException("disallowed");
        }));
        assertFalse(PerfMetricsPlugin.reportOnce(secFlag, () -> {}));

        AtomicBoolean stateFlag = new AtomicBoolean(false);
        assertFalse(PerfMetricsPlugin.reportOnce(stateFlag, () -> {
            throw new IllegalStateException("detached");
        }));
    }
}
