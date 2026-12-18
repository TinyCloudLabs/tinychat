package xyz.tinycloud.exo.session

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.ProviderException
import javax.crypto.AEADBadTagException
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class SecureSessionException(val code: String, message: String, cause: Throwable? = null) :
    Exception(message, cause)

/** Chosen only by native code. Each plugin gets one logical name, Keystore key and no-backup directory. */
enum class SessionSlot(val key: String, val alias: String, val directory: String) {
    BACKEND("xyz.tinycloud.tinychat:session", "tinycloud_session_bearer_v1", "tinycloud-secure-session"),
    VOICEPRINT_RENEWAL("xyz.tinycloud.tinychat:voiceprint-renewal", "tinycloud_voiceprint_renewal_v1", "tinycloud-voiceprint-renewal"),
}

/**
 * AEAD sealing primitive for [SecureSessionCore]. Production uses an Android Keystore
 * AES-256-GCM key; JVM tests inject a standard JCE key.
 */
interface SessionCipherProvider {
    /**
     * Encrypt [plaintext] with [aad], returning `(iv12, ciphertextWithTag)`.
     * Throws [SecureSessionException] with code `UNAVAILABLE` if the Keystore cannot be reached.
     */
    fun encrypt(plaintext: ByteArray, aad: ByteArray): Pair<ByteArray, ByteArray>

    /**
     * Decrypt [ciphertextWithTag] with [iv] and [aad].
     * Returns `null` when the wrapping key no longer exists (e.g. post-reinstall/Keystore reset)
     * or authentication fails (corrupt/tampered blob).
     * Throws [SecureSessionException] with code `UNAVAILABLE` on transient Keystore unavailability.
     */
    fun decrypt(iv: ByteArray, ciphertextWithTag: ByteArray, aad: ByteArray): ByteArray?
}

/**
 * Android Keystore AES-256-GCM cipher provider (TC-4554).
 * Uses StrongBox when available and usable, falling back to TEE on [ProviderException].
 * Never user-authentication-bound so session restore/renewal runs without OS lock prompts.
 */
class AndroidKeystoreCipherProvider(private val context: Context, private val slot: SessionSlot) : SessionCipherProvider {
    companion object {
        private const val PROVIDER = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val TAG_BITS = 128
    }

    private fun loadKeyStore(): KeyStore {
        try {
            return KeyStore.getInstance(PROVIDER).apply { load(null) }
        } catch (e: Exception) {
            throw SecureSessionException("UNAVAILABLE", "Android Keystore unavailable", e)
        }
    }

    private fun masterKey(create: Boolean): SecretKey? {
        val ks = loadKeyStore()
        try {
            (ks.getKey(slot.alias, null) as? SecretKey)?.let { return it }
        } catch (e: ProviderException) {
            throw SecureSessionException("UNAVAILABLE", "Android Keystore temporarily unavailable", e)
        } catch (e: GeneralSecurityException) {
            // Never replace a renewal key on a lookup error: that could destroy a valid rotating grant.
            if (slot == SessionSlot.VOICEPRINT_RENEWAL) {
                throw SecureSessionException("UNAVAILABLE", "Could not access Keystore key", e)
            }
            if (!create) return null
            runCatching { ks.deleteEntry(slot.alias) }
        }
        if (!create) return null

        val strongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
        if (strongBox) {
            try {
                return generate(strongBox = true)
            } catch (_: ProviderException) {
                // StrongBox advertised but unavailable for this key; fall back to TEE.
            }
        }
        return try {
            generate(strongBox = false)
        } catch (e: Exception) {
            throw SecureSessionException("UNAVAILABLE", "Could not create Keystore key", e)
        }
    }

    private fun generate(strongBox: Boolean): SecretKey {
        val spec = KeyGenParameterSpec.Builder(
            slot.alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
        if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            spec.setIsStrongBoxBacked(true)
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        generator.init(spec.build())
        return generator.generateKey()
    }

    override fun encrypt(plaintext: ByteArray, aad: ByteArray): Pair<ByteArray, ByteArray> {
        val key = masterKey(create = true)
            ?: throw SecureSessionException("UNAVAILABLE", "Android Keystore key unavailable")
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, key)
            cipher.updateAAD(aad)
            val ct = cipher.doFinal(plaintext)
            Pair(cipher.iv, ct)
        } catch (e: Exception) {
            throw SecureSessionException("UNAVAILABLE", "Could not seal session", e)
        }
    }

    override fun decrypt(iv: ByteArray, ciphertextWithTag: ByteArray, aad: ByteArray): ByteArray? {
        val key = masterKey(create = false) ?: return null
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
            cipher.updateAAD(aad)
            cipher.doFinal(ciphertextWithTag)
        } catch (_: AEADBadTagException) {
            null
        } catch (_: BadPaddingException) {
            null
        } catch (e: ProviderException) {
            throw SecureSessionException("UNAVAILABLE", "Android Keystore temporarily unavailable", e)
        } catch (e: GeneralSecurityException) {
            null
        }
    }
}

/**
 * Keystore-sealed bearer session storage under `noBackupFilesDir` (TC-4554).
 *
 * Security invariants:
 * - Strictly allowlists key names so the Capacitor bridge cannot read/write arbitrary paths.
 * - Stores sealed blobs (`version(1) || iv(12) || ciphertext+tag`) in `noBackupFilesDir`,
 *   which Android excludes from both cloud backup and device transfer.
 * - Binds AAD to the logical key name; writes atomically via `.tmp` + rename.
 * - The backend bearer discards invalid blobs. For renewal, only a missing file is absence;
 *   an inaccessible or unauthenticated record is an error and stays intact until cleared or replaced.
 */
class SecureSessionCore(
    private val dir: File,
    private val cipher: SessionCipherProvider,
    private val slot: SessionSlot = SessionSlot.BACKEND,
) {
    constructor(context: Context, slot: SessionSlot) : this(
        File(requireNotNull(context.noBackupFilesDir), slot.directory),
        AndroidKeystoreCipherProvider(context, slot),
        slot,
    )

    companion object {
        const val MAX_VALUE_BYTES = 16_384
        private const val FORMAT_VERSION: Byte = 1
        private const val IV_LEN = 12
        private const val MIN_CT_LEN = 16
    }

    private val aad = slot.key.toByteArray(Charsets.UTF_8)
    private val target = run {
        val digest = MessageDigest.getInstance("SHA-256").digest(aad)
        val hex = digest.joinToString("") { "%02x".format(it) }
        File(dir, "$hex.bin")
    }
    private val temp = File(dir, "${target.name}.tmp")

    private fun validateKey(key: String) {
        if (key != slot.key) {
            throw SecureSessionException("INVALID_KEY", "Key is not allowed in secure session storage")
        }
    }

    private fun ensureDirectory() {
        if (!dir.isDirectory && !dir.mkdirs()) {
            throw SecureSessionException("UNAVAILABLE", "Could not create secure session directory")
        }
    }

    // File.exists() alone also returns false on I/O errors or inaccessible directories.
    private fun absent(file: File): Boolean {
        if (file.exists()) return false
        val entries = dir.list() ?: throw SecureSessionException("UNAVAILABLE", "Could not access secure session directory")
        return file.name !in entries
    }

    private fun unreadable(): String? {
        if (slot == SessionSlot.VOICEPRINT_RENEWAL) {
            throw SecureSessionException("UNAVAILABLE", "Could not open sealed renewal")
        }
        target.delete()
        return null
    }

    fun get(key: String): String? = synchronized(slot) {
        validateKey(key)
        ensureDirectory()
        if (absent(target)) return null
        val blob = try {
            target.readBytes()
        } catch (e: IOException) {
            throw SecureSessionException("UNAVAILABLE", "Could not read sealed session", e)
        }
        if (blob.size !in (1 + IV_LEN + MIN_CT_LEN)..(1 + IV_LEN + MIN_CT_LEN + MAX_VALUE_BYTES) ||
            blob[0] != FORMAT_VERSION
        ) return unreadable()
        val iv = blob.copyOfRange(1, 1 + IV_LEN)
        val ct = blob.copyOfRange(1 + IV_LEN, blob.size)
        val plaintext = cipher.decrypt(iv, ct, aad) ?: return unreadable()
        return String(plaintext, Charsets.UTF_8)
    }

    fun set(key: String, value: String) = synchronized(slot) {
        validateKey(key)
        val plaintext = value.toByteArray(Charsets.UTF_8)
        if ((plaintext.isEmpty() && slot == SessionSlot.BACKEND) || plaintext.size > MAX_VALUE_BYTES) {
            throw SecureSessionException("VALUE_TOO_LARGE", "Invalid session value size")
        }
        val (iv, ct) = cipher.encrypt(plaintext, aad)
        if (iv.size != IV_LEN) {
            throw SecureSessionException("UNAVAILABLE", "Unexpected GCM IV length")
        }
        ensureDirectory()
        try {
            FileOutputStream(temp).use {
                it.write(FORMAT_VERSION.toInt())
                it.write(iv)
                it.write(ct)
                it.fd.sync()
            }
            if (!temp.renameTo(target)) {
                temp.delete()
                throw SecureSessionException("UNAVAILABLE", "Could not commit sealed session")
            }
        } catch (e: SecureSessionException) {
            throw e
        } catch (e: IOException) {
            temp.delete()
            throw SecureSessionException("UNAVAILABLE", "Could not write sealed session", e)
        }
    }

    fun remove(key: String) = synchronized(slot) {
        validateKey(key)
        ensureDirectory()
        val removed = target.delete() || absent(target)
        val tempRemoved = temp.delete() || absent(temp)
        if (!removed || !tempRemoved) {
            throw SecureSessionException("UNAVAILABLE", "Could not remove sealed session")
        }
    }
}
