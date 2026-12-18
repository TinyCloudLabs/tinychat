import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "../../..");
const frontend = path.join(repo, "frontend");
const read = (rel: string) => readFileSync(path.join(repo, rel), "utf8");

function walkFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walkFiles(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
  );
}

describe("Phase 0 release hygiene", () => {
  test("production Vite build excludes perf-feed.html, dist-perf, and fixture globals", () => {
    const viteCfg = read("frontend/vite.config.ts");
    expect(viteCfg).not.toContain("perf-feed");
    expect(viteCfg).not.toContain("dist-perf");

    const outDir = mkdtempSync(path.join("/var/tmp", "exo-prod-hygiene."));
    try {
      const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: "production" };
      delete env.TAURI_ENV_PLATFORM;
      const build = Bun.spawnSync(
        [process.execPath, "x", "vite", "build", "--mode", "production", "--outDir", outDir, "--emptyOutDir"],
        { cwd: frontend, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(build.exitCode, build.stderr.toString()).toBe(0);
      const relative = walkFiles(outDir).map((file) => path.relative(outDir, file));
      expect(relative.filter((file) => /perf-feed|dist-perf|^perf\//.test(file))).toEqual([]);
      for (const file of relative.filter((item) => /\.(js|html)$/.test(item))) {
        expect(readFileSync(path.join(outDir, file), "utf8")).not.toContain("__exoPerf");
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 600_000);

  test("Android release checks reject public/perf and perf-feed.html", () => {
    const gradle = read("mobile/android/app/build.gradle");
    expect(gradle).toContain("src/main/assets/public/perf");
    expect(gradle).toContain("src/main/assets/public/perf-feed.html");

    const verifySh = read("scripts/release/verify-android-release.sh");
    expect(verifySh).toContain("public/(perf/|perf-feed");
  });

  test("Desktop Cargo and lib.rs gate perf-probe off default builds", () => {
    const cargoToml = read("desktop/src-tauri/Cargo.toml");
    const defaultMatch = /^default\s*=\s*\[([^\]]*)\]/m.exec(cargoToml);
    expect(defaultMatch).not.toBeNull();
    expect(defaultMatch![1]).not.toContain("perf-probe");
    expect(cargoToml).toMatch(/^perf-probe\s*=\s*\[\]/m);

    const libRs = read("desktop/src-tauri/src/lib.rs");
    expect(libRs).toMatch(/#\[cfg\(feature\s*=\s*"perf-probe"\)\]\s*mod perf_probe;/);
    expect(libRs).toMatch(/#\[cfg\(feature\s*=\s*"perf-probe"\)\]\s*perf_probe::maybe_run/);
  });

  test("iOS EXO_PERF probe is strictly DEBUG-only in ExoBridgeViewController.swift", () => {
    const vc = read("mobile/ios/App/App/ExoBridgeViewController.swift");
    const stack: string[] = [];
    for (const line of vc.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#if ")) {
        stack.push(trimmed);
      } else if (trimmed.startsWith("#endif")) {
        expect(stack.length).toBeGreaterThan(0);
        stack.pop();
      } else if (trimmed.includes("EXO_PERF") || trimmed.includes("startPerfProbe(")) {
        expect(stack.includes("#if DEBUG")).toBe(true);
      }
    }
    expect(stack).toEqual([]);
  });
});
