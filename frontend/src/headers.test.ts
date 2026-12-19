import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// public/_headers is what Cloudflare Pages serves with every static response, the app's pages included.
const sections = new Map<string, string[]>();
let current = "";
for (const line of readFileSync(new URL("../public/_headers", import.meta.url), "utf8").split("\n")) {
  if (line.trim() === "" || line.startsWith("#")) continue;
  if (!line.startsWith(" ")) { current = line.trim(); sections.set(current, []); continue; }
  sections.get(current)!.push(line.trim());
}

test("every page and file sends frame-ancestors 'self', so no other site can frame TinyCloud One (TC-3547)", () => {
  expect(sections.get("/*")).toContain("Content-Security-Policy: frame-ancestors 'self'");
});

test("the web and desktop policies let One open tinycloud.site sites (apps/siteLaunch.ts)", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const policies = [
    sections.get("/*")!.find((line) => line.includes("connect-src"))!,
    read("../index.html"),
    (JSON.parse(read("../../desktop/src-tauri/tauri.conf.json")) as { app: { security: { csp: Record<string, string> } } }).app.security.csp["connect-src"]!,
  ];
  for (const policy of policies) expect(policy).toContain(" https://tinycloud.site ");
});
