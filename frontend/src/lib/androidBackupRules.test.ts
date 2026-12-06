// TC-4554: Android cloud backup and device-to-device transfer both leave out the OpenKey session, the WebView's
// storage, local voice recordings and speech models.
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
const excludes = (xml: string) => rules(xml).filter((r) => r.kind === "exclude").map((r) => `${r.domain}:${r.path}`).sort();

const PRIVATE = ["file:models/", "file:voice-notes/", "root:app_webview/", "sharedpref:openkey_secure_store.xml"];

describe("Android backup rules", () => {
  const manifest = read("AndroidManifest.xml");
  const full = withoutComments(read("res/xml/backup_rules.xml"));
  const extraction = withoutComments(read("res/xml/data_extraction_rules.xml"));

  test("the manifest points at both rule files", () => {
    expect(manifest).toContain('android:fullBackupContent="@xml/backup_rules"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
  });

  test("Android 6-11 (full-backup-content) excludes the WebView, voice recordings and models", () => {
    expect(full).toContain("<full-backup-content>");
    expect(excludes(full)).toEqual(PRIVATE);
    expect(rules(full).filter((r) => r.kind === "include")).toEqual([]);
  });

  for (const tag of ["cloud-backup", "device-transfer"]) {
    test(`Android 12+ ${tag} excludes all of them`, () => {
      const part = section(extraction, tag);
      expect(excludes(part)).toEqual(PRIVATE);
      expect(rules(part).filter((r) => r.kind === "include")).toEqual([]);
    });
  }

  test("the excluded paths are the directories the app writes", () => {
    const java = join(RES, "java/xyz/tinycloud/exo");
    expect(readFileSync(join(java, "capture/CaptureEngine.kt"), "utf8")).toContain('File(context.filesDir, "voice-notes")');
    expect(readFileSync(join(java, "stt/ModelStore.kt"), "utf8")).toContain('File(context.applicationContext.filesDir, "models")');
  });
});
