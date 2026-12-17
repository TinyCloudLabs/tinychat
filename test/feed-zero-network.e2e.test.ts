// Deterministic Phase 0 0-network gate (held + started modes) and fixture mix checks
// over the real production build of `frontend/perf-feed.html` (`build:perf-fixture`).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "playwright";

setDefaultTimeout(60_000);

const repoRoot = path.resolve(import.meta.dir, "..");
const frontendDir = path.join(repoRoot, "frontend");
const budgets = JSON.parse(readFileSync(path.join(import.meta.dir, "perf/web-perf-budgets.json"), "utf8"));
const HELD_BUDGET_MS: number = budgets.metrics["web.fixtureHeldFirstPaintMs"].max;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

let fixtureDir = "";
let server: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let browser: Browser;

function resolveAsset(pathname: string): string | null {
  const clean = pathname === "/" ? "perf-feed.html" : pathname.replace(/^\/+/, "");
  const resolved = path.resolve(fixtureDir, clean);
  if (resolved !== fixtureDir && !resolved.startsWith(`${fixtureDir}${path.sep}`)) return null;
  try {
    return statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

beforeAll(async () => {
  fixtureDir = mkdtempSync(path.join("/var/tmp", "exo-dist-perf-"));
  const build = Bun.spawnSync(
    [process.execPath, "run", "--cwd", frontendDir, "build:perf-fixture"],
    {
      cwd: repoRoot,
      env: { ...process.env, PERF_OUT: fixtureDir },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (build.exitCode !== 0) {
    throw new Error(`build:perf-fixture failed:\n${build.stderr.toString()}\n${build.stdout.toString()}`);
  }

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const file = resolveAsset(url.pathname);
      if (!file) return new Response("Not found", { status: 404 });
      const ext = path.extname(file);
      return new Response(Bun.file(file), {
        headers: { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" },
      });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
}, 180_000);

afterAll(async () => {
  await Promise.race([browser?.close(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  server?.stop(true);
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

describe("Phase 0 deterministic 0-network gate", () => {
  test("held mode: exo:feed-first-paint (from=device-copy) fires within budget while all external requests stay held", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    let heldExternalCount = 0;
    try {
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === baseUrl || url.protocol === "data:" || url.protocol === "blob:") {
          return route.continue();
        }
        heldExternalCount += 1;
        return new Promise(() => {});
      });

      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));

      const remote = encodeURIComponent("https://api.tinycloud.invalid/perf-hold");
      await page.goto(`${baseUrl}/perf-feed.html?mode=device-copy&needs=54&updates=6&mix=mixed&network=immediate&remote=${remote}`);
      await page.waitForFunction(() => (window as unknown as { __exoPerf?: { done?: boolean } }).__exoPerf?.done === true, null, { timeout: 30_000 });

      const report = await page.evaluate(() => {
        const perf = (window as unknown as { __exoPerf: any }).__exoPerf;
        return {
          seededFromIdb: perf.seededFromIdb,
          exoMarks: perf.exoMarks,
          cardCount: document.querySelectorAll("li[data-card-key]").length,
        };
      });

      expect(errors).toEqual([]);
      expect(report.seededFromIdb).toBe(true);
      expect(report.cardCount).toBeGreaterThan(0);
      expect(heldExternalCount).toBeGreaterThanOrEqual(1);

      const firstPaint = report.exoMarks.find((mark: { name: string }) => mark.name === "exo:feed-first-paint");
      expect(firstPaint).toBeDefined();
      expect(firstPaint.detail).toEqual({ from: "device-copy" });
      expect(firstPaint.startTime).toBeLessThanOrEqual(HELD_BUDGET_MS);
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      await context.close();
    }
  });

  test("started mode: 0 non-app-origin requests start before exo:feed-first-paint", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const remoteRequests: { startedAfterFirstPaint: boolean }[] = [];
    try {
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === baseUrl || url.protocol === "data:" || url.protocol === "blob:") {
          return route.continue();
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: '{"ok":true}',
        });
      });

      const page = await context.newPage();
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.origin === baseUrl || url.protocol === "data:" || url.protocol === "blob:") return;
        remoteRequests.push({ startedAfterFirstPaint: true });
      });

      const remote = encodeURIComponent("https://api.tinycloud.invalid/perf-deferred");
      await page.goto(`${baseUrl}/perf-feed.html?mode=device-copy&needs=54&updates=6&mix=mixed&network=deferred&remote=${remote}`);
      await page.waitForFunction(() => (window as unknown as { __exoPerf?: { done?: boolean; loads?: number } }).__exoPerf?.done === true, null, { timeout: 30_000 });
      await page.waitForFunction(
        () => performance.getEntriesByType("resource").some((entry) => entry.name.includes("api.tinycloud.invalid")),
        null,
        { timeout: 10_000 },
      );

      const snapshot = await page.evaluate(() => {
        const perf = (window as unknown as { __exoPerf: any }).__exoPerf;
        const marks = perf.exoMarks as { name: string; startTime: number; detail?: Record<string, string> }[];
        const firstPaint = marks.find((mark) => mark.name === "exo:feed-first-paint")!;
        const resources = performance.getEntriesByType("resource").map((entry) => ({
          name: entry.name,
          startTime: entry.startTime,
        }));
        const externalResources = resources.filter(
          (entry) => !entry.name.startsWith(location.origin) && !entry.name.startsWith("data:") && !entry.name.startsWith("blob:"),
        );
        const beforeFirstPaint = externalResources.filter((entry) => entry.startTime < firstPaint.startTime);
        return { firstPaint, externalCount: externalResources.length, beforeCount: beforeFirstPaint.length };
      });

      expect(snapshot.firstPaint.detail).toEqual({ from: "device-copy" });
      expect(snapshot.externalCount).toBeGreaterThanOrEqual(1);
      expect(remoteRequests.length).toBeGreaterThanOrEqual(1);
      expect(snapshot.beforeCount).toBe(0);
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      await context.close();
    }
  });

  for (const mix of ["plain", "typed", "mixed"] as const) {
    test(`fixture renders ${mix} cards cleanly and emits exo:boot + exo:feed-first-paint`, async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(`${baseUrl}/perf-feed.html?mode=device-copy&needs=27&updates=3&mix=${mix}&network=none`);
        await page.waitForFunction(() => (window as unknown as { __exoPerf?: { done?: boolean } }).__exoPerf?.done === true, null, { timeout: 30_000 });
        const result = await page.evaluate(() => {
          const perf = (window as unknown as { __exoPerf: any }).__exoPerf;
          return {
            exoMarks: perf.exoMarks,
            cards: document.querySelectorAll("li[data-card-key]").length,
          };
        });
        expect(result.cards).toBeGreaterThan(0);
        expect(result.exoMarks.map((mark: { name: string }) => mark.name)).toContain("exo:boot");
        expect(result.exoMarks.map((mark: { name: string }) => mark.name)).toContain("exo:feed-first-paint");
      } finally {
        await context.close();
      }
    });
  }
});
