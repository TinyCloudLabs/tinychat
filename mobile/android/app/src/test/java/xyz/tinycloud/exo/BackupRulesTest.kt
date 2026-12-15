package xyz.tinycloud.exo

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * TC-4554 / TC-1441 (Option 5A): Verify Android Auto Backup (API 24-30) and Data Extraction Rules
 * (API 31+) keep all app backup domains (`root`, `file`, `database`, `sharedpref`, `external`)
 * out of Google cloud backup while allowing local phone-to-phone `<device-transfer>` of
 * `voice-notes/` only, and that `AndroidManifest.xml` wires both rule files.
 */
class BackupRulesTest {
    private val allExcludedDomains = setOf(
        "root" to ".",
        "file" to ".",
        "database" to ".",
        "sharedpref" to ".",
        "external" to ".",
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

    private fun rulesUnder(parent: Element, tag: String): Set<Pair<String, String>> {
        val out = mutableSetOf<Pair<String, String>>()
        val nodes = parent.getElementsByTagName(tag)
        for (i in 0 until nodes.length) {
            val el = nodes.item(i) as Element
            out.add(el.getAttribute("domain") to el.getAttribute("path"))
        }
        return out
    }

    private fun includesUnder(parent: Element): Set<Pair<String, String>> = rulesUnder(parent, "include")

    private fun excludesUnder(parent: Element): Set<Pair<String, String>> = rulesUnder(parent, "exclude")

    @Test
    fun manifestReferencesBothBackupRuleFiles() {
        val manifest = parseXml(File(mainDir(), "AndroidManifest.xml"))
        val app = manifest.getElementsByTagName("application").item(0) as Element
        val androidNs = "http://schemas.android.com/apk/res/android"
        assertEquals("true", app.getAttributeNS(androidNs, "allowBackup"))
        assertEquals("@xml/backup_rules", app.getAttributeNS(androidNs, "fullBackupContent"))
        assertEquals("@xml/data_extraction_rules", app.getAttributeNS(androidNs, "dataExtractionRules"))
    }

    @Test
    fun backupRulesExcludeSensitiveDirectories() {
        val doc = parseXml(File(mainDir(), "res/xml/backup_rules.xml"))
        assertEquals("full-backup-content", doc.tagName)
        assertTrue(
            "backup_rules.xml must not include paths",
            includesUnder(doc).isEmpty(),
        )
        val excludes = excludesUnder(doc)
        assertTrue(
            "backup_rules.xml missing excludes: ${allExcludedDomains - excludes}",
            excludes.containsAll(allExcludedDomains),
        )
    }

    @Test
    fun dataExtractionRulesBlockCloudBackupAndAllowOnlyVoiceNotesOnDeviceTransfer() {
        val doc = parseXml(File(mainDir(), "res/xml/data_extraction_rules.xml"))
        assertEquals("data-extraction-rules", doc.tagName)

        val cloudBackup = doc.getElementsByTagName("cloud-backup").item(0) as Element
        assertTrue(
            "cloud-backup must not include paths",
            includesUnder(cloudBackup).isEmpty(),
        )
        val cloudExcludes = excludesUnder(cloudBackup)
        assertTrue(
            "cloud-backup missing excludes: ${allExcludedDomains - cloudExcludes}",
            cloudExcludes.containsAll(allExcludedDomains),
        )

        val deviceTransfer = doc.getElementsByTagName("device-transfer").item(0) as Element
        assertEquals(
            setOf("file" to "voice-notes/"),
            includesUnder(deviceTransfer),
        )
        assertTrue(
            "device-transfer must not mix excludes with strict voice-notes allowlist",
            excludesUnder(deviceTransfer).isEmpty(),
        )
    }
}
