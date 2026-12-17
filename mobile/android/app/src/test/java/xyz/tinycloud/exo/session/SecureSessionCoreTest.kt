package xyz.tinycloud.exo.session

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.test.assertFailsWith

class SecureSessionCoreTest {
    @Rule
    @JvmField
    val tmp = TemporaryFolder()

    private val sessionKey = "xyz.tinycloud.tinychat:session"

    private class JvmAesGcmCipherProvider(
        var key: SecretKey? = generateKey(),
        var transientFailure: Boolean = false,
    ) : SessionCipherProvider {
        private val rng = SecureRandom()

        companion object {
            fun generateKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        }

        override fun encrypt(plaintext: ByteArray, aad: ByteArray): Pair<ByteArray, ByteArray> {
            if (transientFailure) throw SecureSessionException("UNAVAILABLE", "Keystore busy")
            val active = key ?: generateKey().also { key = it }
            val iv = ByteArray(12).also { rng.nextBytes(it) }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, active, GCMParameterSpec(128, iv))
            cipher.updateAAD(aad)
            return Pair(iv, cipher.doFinal(plaintext))
        }

        override fun decrypt(iv: ByteArray, ciphertextWithTag: ByteArray, aad: ByteArray): ByteArray? {
            if (transientFailure) throw SecureSessionException("UNAVAILABLE", "Keystore busy")
            val active = key ?: return null
            return try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, active, GCMParameterSpec(128, iv))
                cipher.updateAAD(aad)
                cipher.doFinal(ciphertextWithTag)
            } catch (_: AEADBadTagException) {
                null
            }
        }
    }

    @Test
    fun roundTripsSealedSessionAndDoesNotStorePlaintextOnDisk() {
        val dir = File(tmp.root, "secure-session")
        val core = SecureSessionCore(dir, JvmAesGcmCipherProvider())
        val payload = """{"token":"jwt.header.secretpayload","expiresAt":9999999999999,"address":"0xabc"}"""

        assertNull(core.get(sessionKey))
        core.set(sessionKey, payload)
        assertEquals(payload, core.get(sessionKey))

        val files = dir.listFiles().orEmpty().filter { it.isFile }
        assertEquals(1, files.size)
        val rawDisk = files[0].readText(Charsets.ISO_8859_1)
        assertFalse("plaintext token must never appear on disk", rawDisk.contains("secretpayload"))

        core.remove(sessionKey)
        assertNull(core.get(sessionKey))
        assertEquals(0, dir.listFiles().orEmpty().size)
    }

    @Test
    fun rejectsUnknownKeysAndOversizedValues() {
        val core = SecureSessionCore(File(tmp.root, "secure-session"), JvmAesGcmCipherProvider())

        for (badKey in listOf("../escape", "other:key", "", "xyz.tinycloud.tinychat:session2")) {
            try {
                core.set(badKey, "x")
                fail("expected INVALID_KEY for $badKey")
            } catch (e: SecureSessionException) {
                assertEquals("INVALID_KEY", e.code)
            }
            try {
                core.get(badKey)
                fail("expected INVALID_KEY on get for $badKey")
            } catch (e: SecureSessionException) {
                assertEquals("INVALID_KEY", e.code)
            }
        }

        try {
            core.set(sessionKey, "a".repeat(SecureSessionCore.MAX_VALUE_BYTES + 1))
            fail("expected VALUE_TOO_LARGE")
        } catch (e: SecureSessionException) {
            assertEquals("VALUE_TOO_LARGE", e.code)
        }
    }

    @Test
    fun renewalSurvivesRestartAndFailedRotationButCannotBeReadAsTheBackendBearer() {
        val slot = SessionSlot.VOICEPRINT_RENEWAL
        val dir = tmp.newFolder()
        val provider = JvmAesGcmCipherProvider()
        fun reopen() = SecureSessionCore(dir, provider, slot)
        val backend = SecureSessionCore(dir, provider)

        assertNull(reopen().get(slot.key))
        reopen().set(slot.key, "original-renewal")
        assertFalse(dir.listFiles()!!.single().readText(Charsets.ISO_8859_1).contains("original-renewal"))
        assertEquals("INVALID_KEY", assertFailsWith<SecureSessionException> { backend.get(slot.key) }.code)
        assertNull(backend.get(sessionKey))

        provider.transientFailure = true
        assertEquals("UNAVAILABLE", assertFailsWith<SecureSessionException> { reopen().get(slot.key) }.code)
        assertFailsWith<SecureSessionException> { reopen().set(slot.key, "uncommitted") }
        provider.transientFailure = false
        assertEquals("original-renewal", reopen().get(slot.key))

        val rotated = "é".repeat(SecureSessionCore.MAX_VALUE_BYTES / 2)
        reopen().set(slot.key, rotated)
        assertFailsWith<SecureSessionException> { reopen().set(slot.key, rotated + "x") }
        assertEquals(rotated, reopen().get(slot.key))
        reopen().remove(slot.key)
        reopen().remove(slot.key)
        assertNull(reopen().get(slot.key))
    }

    @Test
    fun onlyMissingRenewalIsAbsentAndClearWorksWithoutTheWrappingKey() {
        val slot = SessionSlot.VOICEPRINT_RENEWAL
        val dir = tmp.newFolder()
        val provider = JvmAesGcmCipherProvider()
        val core = SecureSessionCore(dir, provider, slot)
        core.set(slot.key, "renewal")
        provider.key = null
        assertEquals("UNAVAILABLE", assertFailsWith<SecureSessionException> { core.get(slot.key) }.code)
        val file = dir.listFiles()!!.single()
        file.writeBytes(byteArrayOf(1))
        assertEquals("UNAVAILABLE", assertFailsWith<SecureSessionException> { core.get(slot.key) }.code)
        core.remove(slot.key)
        assertNull(core.get(slot.key))

        val inaccessible = SecureSessionCore(tmp.newFile(), provider, slot)
        assertEquals("UNAVAILABLE", assertFailsWith<SecureSessionException> { inaccessible.get(slot.key) }.code)
        assertEquals("UNAVAILABLE", assertFailsWith<SecureSessionException> { inaccessible.remove(slot.key) }.code)
    }

    @Test
    fun failsClosedAndDeletesTamperedOrUnreadableBlob() {
        val dir = File(tmp.root, "secure-session")
        val provider = JvmAesGcmCipherProvider()
        val core = SecureSessionCore(dir, provider)

        core.set(sessionKey, """{"token":"t1","expiresAt":9999999999999}""")
        val blobFile = dir.listFiles()!!.single()
        val bytes = blobFile.readBytes()
        bytes[bytes.lastIndex] = (bytes[bytes.lastIndex].toInt() xor 0xFF).toByte()
        blobFile.writeBytes(bytes)

        assertNull(core.get(sessionKey))
        assertFalse("tampered blob must be deleted on fail-closed read", blobFile.exists())

        // Simulate Keystore reset (key missing) after a valid write.
        core.set(sessionKey, """{"token":"t2","expiresAt":9999999999999}""")
        val blobFile2 = dir.listFiles()!!.single()
        provider.key = null
        assertNull(core.get(sessionKey))
        assertFalse("orphaned blob after keystore reset must be deleted", blobFile2.exists())
    }

    @Test
    fun preservesSealedBlobOnTransientKeystoreUnavailability() {
        val dir = File(tmp.root, "secure-session")
        val provider = JvmAesGcmCipherProvider()
        val core = SecureSessionCore(dir, provider)
        val payload = """{"token":"t-persist","expiresAt":9999999999999}"""

        core.set(sessionKey, payload)
        val blobFile = dir.listFiles()!!.single()

        provider.transientFailure = true
        try {
            core.get(sessionKey)
            fail("expected UNAVAILABLE")
        } catch (e: SecureSessionException) {
            assertEquals("UNAVAILABLE", e.code)
        }
        assertTrue("transient unavailability must NOT delete the sealed blob", blobFile.exists())

        provider.transientFailure = false
        assertEquals(payload, core.get(sessionKey))
    }
}
