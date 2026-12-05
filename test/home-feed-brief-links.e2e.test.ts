// Verifies Feed card inline links and BriefSheet geometry in a real browser engine (WebKit by default for macOS
// WKWebView parity, or Chromium via BRIEF_ENGINE=chromium):
// 1. Plain cards render Markdown [label](url) links, bullet lists and TinyCloud/tailnet hosts as clickable anchors.
// 2. Opening "Read the brief" from a lifted DesktopCard opens a full-height reading sheet whose scrollable body never
//    collapses to padding height, and pressing Escape closes only BriefSheet while keeping DesktopCard open.
// 3. Clicking a link inside BriefSheet opens LinkSheet layered above BriefSheet.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, webkit, type Browser, type BrowserType } from "playwright";
import { SITREP_NOW } from "../frontend/src/feed/sitrep.fixtures";
import { buildHarness, serveHarness } from "./exo-ui/harness-server";

setDefaultTimeout(30_000);

const engines: Record<string, BrowserType> = { webkit, chromium };
const engineName = process.env.BRIEF_ENGINE ?? "webkit";
const engine = engines[engineName];
if (!engine) throw new Error(`BRIEF_ENGINE must be webkit or chromium, got ${engineName}`);

let browser: Browser;
let server: ReturnType<typeof serveHarness>;

beforeAll(async () => {
  server = serveHarness(await buildHarness());
  browser = await engine.launch({ headless: true });
}, 120_000);

afterAll(async () => {
  await Promise.race([browser?.close(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  server?.stop(true);
});

test(`${engineName}: desktop lifted card renders clickable inline links, opens BriefSheet at full reading height, layers LinkSheet on top, and closes one layer per Escape`, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.clock.install({ time: new Date(SITREP_NOW) });
  await page.clock.resume();
  await page.goto(`http://127.0.0.1:${server.port}/?screen=home-feed-brief-links&theme=dark&platform=web`);

  // Folded row unwraps Markdown links cleanly without "[link]".
  const row = page.locator('li[data-card-key] button[aria-expanded="false"]').first();
  await row.waitFor({ timeout: 15_000 });
  const rowText = (await row.textContent()) ?? "";
  expect(rowText).toContain("Briefs: Veer · cyber.Fund");
  expect(rowText).not.toContain("[Veer]");

  // Open the card into DesktopCard (1280px fine pointer).
  await row.click();
  const cardDialog = page.locator('[role="dialog"][aria-label="Ready to answer the Teleport review round?"]');
  await cardDialog.waitFor({ timeout: 10_000 });

  // Inline Markdown links and schemeless TinyCloud host are real clickable anchors inside the open card.
  expect(await cardDialog.locator('a[href="https://reports.synthetic-example.ts.net/brief-veer.html"]').textContent()).toBe("Veer");
  expect(await cardDialog.locator('a[href="https://reports.synthetic-example.ts.net/brief-cyberfund.html"]').textContent()).toBe("cyber.Fund");
  expect(await cardDialog.locator('a[href="https://explorer.tinycloud.xyz"]').textContent()).toBe("explorer.tinycloud.xyz");

  // Open Read the brief and verify BriefSheet's geometry in real layout (previously collapsed to ~40px body height).
  await cardDialog.getByRole("button", { name: "Read the brief" }).click();
  const briefHeading = page.getByRole("heading", { name: "Options & trade-offs" });
  await briefHeading.waitFor({ timeout: 10_000 });

  const metrics = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
    const brief = dialogs.find((d) => d.textContent?.includes("Options & trade-offs"))!;
    const scrollBody = [...brief.querySelectorAll<HTMLElement>("div")].find((d) => getComputedStyle(d).overflowY === "auto")!;
    const briefRect = brief.getBoundingClientRect();
    const bodyRect = scrollBody.getBoundingClientRect();
    return {
      dialogWidth: briefRect.width,
      dialogHeight: briefRect.height,
      bodyHeight: bodyRect.height,
      viewportHeight: window.innerHeight,
    };
  });

  // At 1280x800, 88vh is 704px (max-w-3xl = 768px), leaving >500px of readable scrollable body.
  expect(metrics.dialogWidth).toBeGreaterThanOrEqual(740);
  expect(metrics.dialogHeight).toBeGreaterThanOrEqual(680);
  expect(metrics.bodyHeight).toBeGreaterThanOrEqual(500);

  // Clicking a link inside BriefSheet opens LinkSheet visually above BriefSheet (hit-test at center hits LinkSheet).
  await page.locator('[role="dialog"] a[href="https://explorer.tinycloud.xyz/review"]').click();
  const linkSheet = page.locator("[data-link-sheet]");
  await linkSheet.waitFor({ timeout: 10_000 });
  const topHitInsideLinkSheet = await page.evaluate(() => {
    const topEl = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return !!topEl?.closest("[data-link-sheet]");
  });
  expect(topHitInsideLinkSheet).toBe(true);

  // Close LinkSheet, then verify Escape closes BriefSheet first while keeping DesktopCard open.
  await linkSheet.getByRole("button", { name: "Close" }).click();
  await linkSheet.waitFor({ state: "detached", timeout: 10_000 });

  await page.keyboard.press("Escape");
  await briefHeading.waitFor({ state: "detached", timeout: 10_000 });
  expect(await cardDialog.isVisible()).toBe(true);

  // Second Escape closes DesktopCard itself.
  await page.keyboard.press("Escape");
  await cardDialog.waitFor({ state: "detached", timeout: 10_000 });

  await context.close();
});

test(`${engineName}: phone viewport opens BriefSheet full-screen with scrollable body`, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.clock.install({ time: new Date(SITREP_NOW) });
  await page.clock.resume();
  await page.goto(`http://127.0.0.1:${server.port}/?screen=home-feed-brief-links&theme=dark&platform=ios`);

  await page.locator('li[data-card-key] button[aria-expanded="false"]').first().click();
  await page.getByRole("button", { name: "Read the brief" }).click();
  await page.getByRole("heading", { name: "Options & trade-offs" }).waitFor({ timeout: 10_000 });

  const phoneMetrics = await page.evaluate(() => {
    const brief = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const scrollBody = [...brief.querySelectorAll<HTMLElement>("div")].find((d) => getComputedStyle(d).overflowY === "auto")!;
    return {
      dialogHeight: brief.getBoundingClientRect().height,
      bodyHeight: scrollBody.getBoundingClientRect().height,
    };
  });
  expect(phoneMetrics.dialogHeight).toBeGreaterThanOrEqual(800);
  expect(phoneMetrics.bodyHeight).toBeGreaterThanOrEqual(700);
  await context.close();
});
