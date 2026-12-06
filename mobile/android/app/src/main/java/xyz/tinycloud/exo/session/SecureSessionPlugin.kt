package xyz.tinycloud.exo.session

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Android Keystore-backed session bearer plugin (TC-4554).
 * Runs all Keystore/file operations on a dedicated single-thread executor so UI rendering is
 * never blocked and sequential `set`/`remove`/`get` calls preserve strict FIFO ordering.
 */
@CapacitorPlugin(name = "AndroidSecureSession")
class SecureSessionPlugin : Plugin() {
    private lateinit var core: SecureSessionCore
    private val executor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "exo-secure-session").apply { isDaemon = true }
    }

    override fun load() {
        val dir = File(context.noBackupFilesDir, "tinycloud-secure-session")
        core = SecureSessionCore(dir, AndroidKeystoreCipherProvider(context))
    }

    override fun handleOnDestroy() {
        executor.shutdown()
        super.handleOnDestroy()
    }

    private fun runOp(call: PluginCall, block: () -> JSObject) {
        executor.execute {
            try {
                call.resolve(block())
            } catch (e: SecureSessionException) {
                call.reject(e.message, e.code)
            } catch (e: Exception) {
                call.reject(e.message ?: "Secure session operation failed", "UNAVAILABLE")
            }
        }
    }

    @PluginMethod
    fun get(call: PluginCall) {
        val key = call.getString("key")
        if (key == null) {
            call.reject("key must be a string", "INVALID_ARGUMENT")
            return
        }
        runOp(call) {
            JSObject().put("value", core.get(key) ?: JSObject.NULL)
        }
    }

    @PluginMethod
    fun set(call: PluginCall) {
        val key = call.getString("key")
        val value = call.getString("value")
        if (key == null || value == null) {
            call.reject("key and value must be strings", "INVALID_ARGUMENT")
            return
        }
        runOp(call) {
            core.set(key, value)
            JSObject()
        }
    }

    @PluginMethod
    fun remove(call: PluginCall) {
        val key = call.getString("key")
        if (key == null) {
            call.reject("key must be a string", "INVALID_ARGUMENT")
            return
        }
        runOp(call) {
            core.remove(key)
            JSObject()
        }
    }
}
