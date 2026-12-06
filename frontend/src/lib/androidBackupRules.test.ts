// TC-1441 (data-at-rest review Item #4, Edit 4 / D4 Option A): Android backup never carries the WebView's storage,
// local voice recordings or speech models to the cloud; device-to-device transfer still moves voice recordings.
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

  test("Android 12+ cloud backup excludes all of them", () => {
    expect(excludes(section(extraction, "cloud-backup"))).toEqual(PRIVATE);
  });

  test("Android 12+ device transfer keeps voice recordings (D4 Option A) and still drops the OpenKey session", () => {
    const transfer = section(extraction, "device-transfer");
    expect(excludes(transfer)).toEqual(["sharedpref:openkey_secure_store.xml"]);
    expect(transfer).not.toContain("voice-notes");
  });

  test("the excluded paths are the directories the app writes", () => {
    const java = join(RES, "java/xyz/tinycloud/exo");
    expect(readFileSync(join(java, "capture/CaptureEngine.kt"), "utf8")).toContain('File(context.filesDir, "voice-notes")');
    expect(readFileSync(join(java, "stt/ModelStore.kt"), "utf8")).toContain('File(context.applicationContext.filesDir, "models")');
  });
});
