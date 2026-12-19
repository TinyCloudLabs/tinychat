package xyz.tinycloud.exo.session

import com.getcapacitor.Bridge
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import xyz.tinycloud.exo.OneWebView

private const val BUNDLED_ORIGIN = "https://localhost"

/** One installation-local renewal record, separate from the ordinary One bearer. */
@CapacitorPlugin(name = "VoiceprintRenewal")
class VoiceprintRenewalPlugin : Plugin() {
    private val slot = SessionSlot.VOICEPRINT_RENEWAL
    private val core by lazy { SecureSessionCore(context, slot) }

    // Capacitor's WebMessageListener restricts callers to the main frame and its allowed origins.
    // Never accept the legacy all-frame bridge, a dev server, live updates or a wider origin list.
    private fun bundledPage(): Boolean {
        val view = bridge.webView as? OneWebView ?: return false
        return !activity.isDestroyed && !view.usesLegacyBridge &&
            !bridge.config.isLoggingEnabled && !bridge.config.isUsingLegacyBridge &&
            bridge.serverUrl == null && bridge.serverBasePath == Bridge.DEFAULT_WEB_ASSET_DIR &&
            bridge.allowedOriginRules.singleOrNull() == BUNDLED_ORIGIN &&
            view.url?.startsWith("$BUNDLED_ORIGIN/") == true
    }

    private fun unavailable(call: PluginCall) {
        call.reject("Protected voiceprint storage unavailable", "UNAVAILABLE")
    }

    private fun runOp(call: PluginCall, operation: () -> JSObject?) {
        // WebView.url is UI-thread only. Use Capacitor's serial worker for Keystore and disk,
        // then check the destination again before returning any renewal material.
        bridge.executeOnMainThread {
            if (!bundledPage()) return@executeOnMainThread unavailable(call)
            bridge.execute {
                val result = try {
                    operation()
                } catch (_: Exception) {
                    return@execute unavailable(call)
                }
                bridge.executeOnMainThread {
                    if (!bundledPage()) unavailable(call)
                    else if (result == null) call.resolve()
                    else call.resolve(result)
                }
            }
        }
    }

    @PluginMethod
    fun read(call: PluginCall) = runOp(call) {
        JSObject().put("value", core.get(slot.key) ?: JSObject.NULL)
    }

    @PluginMethod
    fun write(call: PluginCall) {
        val value = call.getString("value") ?: return call.reject("Expected a renewal string", "INVALID_ARGUMENT")
        runOp(call) {
            core.set(slot.key, value)
            null
        }
    }

    @PluginMethod
    fun clear(call: PluginCall) = runOp(call) {
        core.remove(slot.key)
        null
    }
}
