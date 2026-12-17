package xyz.tinycloud.exo;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.atomic.AtomicBoolean;

/** Reports the first Feed paint milestone to Android's Activity startup timing. */
@CapacitorPlugin(name = "PerfMetrics")
public class PerfMetricsPlugin extends Plugin {
    private final AtomicBoolean reported = new AtomicBoolean(false);

    static boolean reportOnce(AtomicBoolean flag, Runnable action) {
        if (!flag.compareAndSet(false, true)) return false;
        try {
            action.run();
            return true;
        } catch (SecurityException | IllegalStateException ignored) {
            return false;
        }
    }

    @PluginMethod
    public void reportFullyDrawn(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve(new JSObject().put("reported", false));
            return;
        }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                call.resolve(new JSObject().put("reported", false));
                return;
            }
            boolean didReport = reportOnce(reported, activity::reportFullyDrawn);
            call.resolve(new JSObject().put("reported", didReport));
        });
    }
}
