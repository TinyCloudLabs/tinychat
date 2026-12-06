package xyz.tinycloud.exo

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * TC-4554: Verify Android Auto Backup (API 24-30) and Data Extraction Rules (API 31+)
 * exclude WebView storage (`app_webview/`), recordings (`voice-notes/`), on-device STT models
 * (`models/`), and OpenKey secure prefs (`openkey_secure_store.xml`), and that
 * `AndroidManifest.xml` wires both rule files.
 */
class BackupRulesTest {
    private val expectedExcludes = setOf(
        "sharedpref" to "openkey_secure_store.xml",
        "root" to "app_webview/",
        "file" to "voice-notes/",
        "file" to "models/",
    )

    private fun mainDir(): File {
        val candidates = listOf(
            File("src/main"),
            File("app/src/main"),
            File("mobile/android/app/src/main"),
        )
        return candidates.firstOrNull { it.isDirectory }
            ?: error("Could not locate Android src/main directory from ${File(".").absolutePath}")
    }

    private fun parseXml(file: File) =
        DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
            .newDocumentBuilder()
            .parse(file)
            .documentElement

    private fun excludesUnder(parent: Element): Set<Pair<String, String>> {
        val out = mutableSetOf<Pair<String, String>>()
        val nodes = parent.getElementsByTagName("exclude")
        for (i in 0 until nodes.length) {
            val el = nodes.item(i) as Element
            out.add(el.getAttribute("domain") to el.getAttribute("path"))
        }
        return out
    }

    @Test
    fun manifestReferencesBothBackupRuleFiles() {
        val manifest = parseXml(File(mainDir(), "AndroidManifest.xml"))
        val app = manifest.getElementsByTagName("application").item(0) as Element
        assertEquals(
            "@xml/backup_rules",
            app.getAttributeNS("http://schemas.android.com/apk/res/android", "fullBackupContent"),
        )
        assertEquals(
            "@xml/data_extraction_rules",
            app.getAttributeNS("http://schemas.android.com/apk/res/android", "dataExtractionRules"),
        )
    }

    @Test
    fun backupRulesExcludeSensitiveDirectories() {
        val doc = parseXml(File(mainDir(), "res/xml/backup_rules.xml"))
        assertEquals("full-backup-content", doc.tagName)
        val excludes = excludesUnder(doc)
        assertTrue(
            "backup_rules.xml missing excludes: ${expectedExcludes - excludes}",
            excludes.containsAll(expectedExcludes),
        )
    }

    @Test
    fun dataExtractionRulesExcludeSensitiveDirectoriesFromCloudAndTransfer() {
        val doc = parseXml(File(mainDir(), "res/xml/data_extraction_rules.xml"))
        assertEquals("data-extraction-rules", doc.tagName)

        val cloudBackup = doc.getElementsByTagName("cloud-backup").item(0) as Element
        val cloudExcludes = excludesUnder(cloudBackup)
        assertTrue(
            "cloud-backup missing excludes: ${expectedExcludes - cloudExcludes}",
            cloudExcludes.containsAll(expectedExcludes),
        )

        val deviceTransfer = doc.getElementsByTagName("device-transfer").item(0) as Element
        val transferExcludes = excludesUnder(deviceTransfer)
        assertTrue(
            "device-transfer missing excludes: ${expectedExcludes - transferExcludes}",
            transferExcludes.containsAll(expectedExcludes),
        )
    }
}
