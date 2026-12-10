import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// index.html carries an inline <style> for the pre-paint boot shell. By default Tauri's asset CSP
// modification injects a nonce onto every <style> element and appends `'nonce-...'` to `style-src`,
// which causes browsers/WKWebView to ignore `'unsafe-inline'` and block runtime `<style>` tags such
// as OpenKey's modal stylesheet. This ties index.html and tauri.conf.json together so `style-src`
// asset modification stays disabled while `script-src` hashing remains active.
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

const indexHtml = read("../../index.html");
const tauriSecurity = (
  JSON.parse(read("../../../desktop/src-tauri/tauri.conf.json")) as {
    app: {
      security: {
        dangerousDisableAssetCspModification?: boolean | string[];
        csp: Record<string, string>;
      };
    };
  }
).app.security;

describe("desktop Content-Security-Policy and style-src unsafe-inline", () => {
  test("style-src includes 'unsafe-inline' and no nonce or hash sources", () => {
    const styleSources = (tauriSecurity.csp["style-src"] ?? "").split(/\s+/).filter(Boolean);
    expect(styleSources).toContain("'unsafe-inline'");
    expect(styleSources.filter((source) => source.startsWith("'nonce-") || source.startsWith("'sha"))).toEqual([]);
  });

  test("dangerousDisableAssetCspModification disables style-src without disabling script-src", () => {
    if (/<style[\s>]/i.test(indexHtml)) {
      expect(Array.isArray(tauriSecurity.dangerousDisableAssetCspModification)).toBe(true);
      const disabled = tauriSecurity.dangerousDisableAssetCspModification as string[];
      expect(disabled).toContain("style-src");
      expect(disabled).not.toContain("script-src");
    }
  });
});
