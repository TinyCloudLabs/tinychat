package xyz.tinycloud.exo;

import android.content.Context;
import android.util.AttributeSet;
import com.getcapacitor.CapacitorWebView;
import com.getcapacitor.MessageHandler;

/**
 * Capacitor also falls back to addJavascriptInterface when listener registration throws,
 * even on WebViews advertising WebMessageListener support. Track the actual fallback so
 * credential plugins can refuse this all-frame bridge without disabling ordinary sign-in.
 */
public final class OneWebView extends CapacitorWebView {
    private boolean legacyBridge;

    public OneWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override public void addJavascriptInterface(Object object, String name) {
        if (object instanceof MessageHandler) legacyBridge = true;
        super.addJavascriptInterface(object, name);
    }

    public boolean getUsesLegacyBridge() {
        return legacyBridge;
    }
}
