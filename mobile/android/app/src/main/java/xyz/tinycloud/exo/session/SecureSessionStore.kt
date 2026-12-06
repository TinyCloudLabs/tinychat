package xyz.tinycloud.exo.session

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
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
class AndroidKeystoreCipherProvider(private val context: Context) : SessionCipherProvider {
    companion object {
        const val ALIAS = "tinycloud_session_bearer_v1"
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
            (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        } catch (e: ProviderException) {
            throw SecureSessionException("UNAVAILABLE", "Android Keystore temporarily unavailable", e)
        } catch (e: GeneralSecurityException) {
            // Key entry unreadable/permanently invalidated: fail closed on read, regenerate on write.
            if (!create) return null
            runCatching { ks.deleteEntry(ALIAS) }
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
            ALIAS,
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
 * - Deletes definitively corrupt/unopenable blobs and returns `null` (fail closed), while
 *   propagating `UNAVAILABLE` on transient Keystore/IO errors without deleting the blob.
 */
class SecureSessionCore(
    private val dir: File,
    private val cipher: SessionCipherProvider,
) {
    companion object {
        val ALLOWED_KEYS: Set<String> = setOf("xyz.tinycloud.tinychat:session")
        const val MAX_VALUE_BYTES = 16_384
        private const val FORMAT_VERSION: Byte = 1
        private const val IV_LEN = 12
        private const val MIN_CT_LEN = 16
    }

    private val lock = Any()

    private fun validateKey(key: String): String {
        if (!ALLOWED_KEYS.contains(key)) {
            throw SecureSessionException("INVALID_KEY", "Key is not allowed in secure session storage")
        }
        return key
    }

    private fun fileFor(key: String): File {
        val digest = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
        val hex = digest.joinToString("") { "%02x".format(it) }
        return File(dir, "$hex.bin")
    }

    fun get(key: String): String? = synchronized(lock) {
        val validKey = validateKey(key)
        val target = fileFor(validKey)
        if (!target.isFile) return null
        val blob = try {
            target.readBytes()
        } catch (e: IOException) {
            throw SecureSessionException("UNAVAILABLE", "Could not read sealed session", e)
        }
        if (blob.size < 1 + IV_LEN + MIN_CT_LEN || blob[0] != FORMAT_VERSION) {
            target.delete()
            return null
        }
        val iv = blob.copyOfRange(1, 1 + IV_LEN)
        val ct = blob.copyOfRange(1 + IV_LEN, blob.size)
        val aad = validKey.toByteArray(Charsets.UTF_8)
        val plaintext = cipher.decrypt(iv, ct, aad)
        if (plaintext == null) {
            target.delete()
            return null
        }
        return String(plaintext, Charsets.UTF_8)
    }

    fun set(key: String, value: String) = synchronized(lock) {
        val validKey = validateKey(key)
        val plaintext = value.toByteArray(Charsets.UTF_8)
        if (plaintext.isEmpty() || plaintext.size > MAX_VALUE_BYTES) {
            throw SecureSessionException("VALUE_TOO_LARGE", "Session value is empty or exceeds size limit")
        }
        val aad = validKey.toByteArray(Charsets.UTF_8)
        val (iv, ct) = cipher.encrypt(plaintext, aad)
        if (iv.size != IV_LEN) {
            throw SecureSessionException("UNAVAILABLE", "Unexpected GCM IV length")
        }
        val blob = ByteArray(1 + IV_LEN + ct.size)
        blob[0] = FORMAT_VERSION
        System.arraycopy(iv, 0, blob, 1, IV_LEN)
        System.arraycopy(ct, 0, blob, 1 + IV_LEN, ct.size)

        if (!dir.exists() && !dir.mkdirs()) {
            throw SecureSessionException("UNAVAILABLE", "Could not create secure session directory")
        }
        val target = fileFor(validKey)
        val temp = File(dir, "${target.name}.tmp")
        try {
            temp.writeBytes(blob)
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

    fun remove(key: String) = synchronized(lock) {
        val validKey = validateKey(key)
        val target = fileFor(validKey)
        val temp = File(dir, "${target.name}.tmp")
        temp.delete()
        if (target.exists() && !target.delete()) {
            throw SecureSessionException("UNAVAILABLE", "Could not remove sealed session")
        }
    }
}
