// TC-4554 / TC-1441 (Option 5A): Android cloud backup excludes all app backup domains (WebView storage,
// voice recordings, speech models, location queue, databases, shared preferences, and external files);
// Android 12+ device-to-device transfer allowlists local voice-notes/ only while keeping everything else excluded.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RES = join(import.meta.dir, "../../../mobile/android/app/src/main");
const read = (path: string) => readFileSync(join(RES, path), "utf8");
const withoutComments = (xml: string) => xml.replace(/<!--[\s\S]*?-->/g, "");

type Rule = { kind: "include" | "exclude"; domain: string; path: string };
function rules(xml: string): Rule[] {
  return [...xml.matchAll(/<(include|exclude)\s+domain="([^"]+)"\s+path="([^"]+)"\s*\/>/g)]
    .map(([, kind, domain, path]) => ({ kind: kind as Rule["kind"], domain: domain!, path: path! }));
}
function section(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (!match) throw new Error(`missing <${tag}>`);
  return match[1]!;
}
const includes = (xml: string) => rules(xml).filter((r) => r.kind === "include").map((r) => `${r.domain}:${r.path}`).sort();
const excludes = (xml: string) => rules(xml).filter((r) => r.kind === "exclude").map((r) => `${r.domain}:${r.path}`).sort();

function matchesRule(rule: Rule, domain: string, target: string): boolean {
  if (rule.domain !== domain) return false;
  if (rule.path === "." || rule.path === target) return true;
  return rule.path.endsWith("/") && target.startsWith(rule.path);
}

/** Evaluates Android FullBackup.BackupScheme include/exclude allowlist precedence. */
function isIncluded(sectionXml: string, domain: string, target: string): boolean {
  const parsed = rules(sectionXml);
  const inc = parsed.filter((r) => r.kind === "include");
  const exc = parsed.filter((r) => r.kind === "exclude");
  const included = inc.length === 0 || inc.some((r) => matchesRule(r, domain, target));
  return included && !exc.some((r) => matchesRule(r, domain, target));
}

const ALL_DOMAINS_EXCLUDED = [
  "database:.",
  "external:.",
  "file:.",
  "root:.",
  "sharedpref:.",
];

const BLOCKED_TARGETS: Array<[string, string]> = [
  ["file", "voice-notes/"],
  ["file", "voice-notes/sample.m4a"],
  ["file", "models/"],
  ["file", "location/"],
  ["root", "app_webview/"],
  ["database", "app.db"],
  ["sharedpref", "openkey_secure_store.xml"],
  ["external", "debug-audio-source.wav"],
];

describe("Android backup rules (Option 5A)", () => {
  const manifest = read("AndroidManifest.xml");
  const full = withoutComments(read("res/xml/backup_rules.xml"));
  const extraction = withoutComments(read("res/xml/data_extraction_rules.xml"));

  test("the manifest points at both rule files with allowBackup enabled", () => {
    expect(manifest).toContain('android:allowBackup="true"');
    expect(manifest).toContain('android:fullBackupContent="@xml/backup_rules"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
  });

  test("Android 6-11 (full-backup-content) excludes all domains including voice-notes, app_webview, and models", () => {
    expect(full).toContain("<full-backup-content>");
    expect(includes(full)).toEqual([]);
    expect(excludes(full)).toEqual(ALL_DOMAINS_EXCLUDED);
    for (const [domain, target] of BLOCKED_TARGETS) {
      expect(isIncluded(full, domain, target)).toBe(false);
    }
  });

  test("Android 12+ cloud-backup excludes all domains including voice-notes, app_webview, and models", () => {
    const cloud = section(extraction, "cloud-backup");
    expect(includes(cloud)).toEqual([]);
    expect(excludes(cloud)).toEqual(ALL_DOMAINS_EXCLUDED);
    for (const [domain, target] of BLOCKED_TARGETS) {
      expect(isIncluded(cloud, domain, target)).toBe(false);
    }
  });

  test("Android 12+ device-transfer allowlists local voice-notes/ only while excluding app_webview, models, databases, and prefs", () => {
    const transfer = section(extraction, "device-transfer");
    expect(includes(transfer)).toEqual(["file:voice-notes/"]);
    expect(excludes(transfer)).toEqual([]);

    expect(isIncluded(transfer, "file", "voice-notes/")).toBe(true);
    expect(isIncluded(transfer, "file", "voice-notes/note-1.m4a")).toBe(true);
    expect(isIncluded(transfer, "file", "voice-notes/note-1.json")).toBe(true);

    const excludedFromTransfer: Array<[string, string]> = [
      ["root", "app_webview/"],
      ["file", "models/"],
      ["file", "location/"],
      ["file", "other/"],
      ["database", "app.db"],
      ["sharedpref", "openkey_secure_store.xml"],
      ["external", "debug-audio-source.wav"],
    ];
    for (const [domain, target] of excludedFromTransfer) {
      expect(isIncluded(transfer, domain, target)).toBe(false);
    }
  });

  test("the covered paths match the directories the Android app writes", () => {
    const java = join(RES, "java/xyz/tinycloud/exo");
    expect(readFileSync(join(java, "capture/CaptureEngine.kt"), "utf8")).toContain('File(context.filesDir, "voice-notes")');
    expect(readFileSync(join(java, "stt/ModelStore.kt"), "utf8")).toContain('File(context.applicationContext.filesDir, "models")');
    expect(readFileSync(join(java, "location/LocationQueue.java"), "utf8")).toContain('new File(context.getFilesDir(), "location")');
    // The backend session and voiceprint renewal use separate slots under this shared no-backup root.
    expect(readFileSync(join(java, "session/SecureSessionStore.kt"), "utf8")).toContain("context.noBackupFilesDir");
    expect(readFileSync(join(java, "replica/ReplicaStorePlugin.kt"), "utf8")).toContain("context.noBackupFilesDir");
    expect(readFileSync(join(java, "replica/SecretStore.kt"), "utf8")).toContain("context.noBackupFilesDir");
  });
});
