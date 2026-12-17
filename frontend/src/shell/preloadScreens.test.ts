import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { markFeedFresh, noteScreen, resetLanesForTests } from "../lib/localFirst/requestLanes";
import { scheduleLazyScreenPreload } from "./preloadScreens";

afterEach(() => {
  resetLanesForTests();
});

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("scheduleLazyScreenPreload", () => {
  test("holds preloading on Feed until BOTH afterFeedFirst and afterFirstPaint resolve, then runs on idle", async () => {
    noteScreen(true);
    let preloaded = 0;
    let triggerPaint: (() => void) | undefined;
    let triggerIdle: (() => void) | undefined;

    const cancel = scheduleLazyScreenPreload(
      [{ preload: async () => { preloaded += 1; } }, { preload: async () => { preloaded += 1; } }],
      {
        isSaveData: () => false,
        waitForFirstPaint: (cb) => {
          triggerPaint = cb;
          return () => {};
        },
        scheduleIdle: (cb) => {
          triggerIdle = cb;
          return () => {};
        },
      },
    );

    await flushMicrotasks();
    expect(preloaded).toBe(0);
    expect(triggerIdle).toBeUndefined();

    // First paint finishes before Feed network load settles: preloading still waits for Feed.
    triggerPaint!();
    await flushMicrotasks();
    expect(preloaded).toBe(0);
    expect(triggerIdle).toBeUndefined();

    // Feed network settles: now idle callback is scheduled, and preload fires only when idle runs.
    markFeedFresh();
    await flushMicrotasks();
    expect(preloaded).toBe(0);
    expect(triggerIdle).toBeTypeOf("function");

    triggerIdle!();
    expect(preloaded).toBe(2);
    cancel();
  });

  test("releases immediately on leaving Feed (noteScreen(false)) once painted", async () => {
    noteScreen(true);
    let preloaded = 0;
    let triggerPaint: (() => void) | undefined;
    let triggerIdle: (() => void) | undefined;

    scheduleLazyScreenPreload(
      [{ preload: async () => { preloaded += 1; } }],
      {
        isSaveData: () => false,
        waitForFirstPaint: (cb) => {
          triggerPaint = cb;
          return () => {};
        },
        scheduleIdle: (cb) => {
          triggerIdle = cb;
          return () => {};
        },
      },
    );

    triggerPaint!();
    noteScreen(false);
    await flushMicrotasks();
    expect(preloaded).toBe(0);
    triggerIdle?.();
    expect(preloaded).toBe(1);
  });

  test("uses setTimeout(150) fallback when requestIdleCallback is unavailable", async () => {
    noteScreen(false);
    let preloaded = 0;
    const originalRic = globalThis.requestIdleCallback;
    const originalWindow = globalThis.window;
    Reflect.deleteProperty(globalThis, "requestIdleCallback");
    if (typeof window !== "undefined") {
      Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: undefined });
    }
    try {
      const cancel = scheduleLazyScreenPreload(
        [{ preload: async () => { preloaded += 1; } }],
        {
          isSaveData: () => false,
          waitForFirstPaint: (cb) => {
            cb();
            return () => {};
          },
        },
      );
      await flushMicrotasks();
      expect(preloaded).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(preloaded).toBe(1);
      cancel();
    } finally {
      globalThis.requestIdleCallback = originalRic;
      if (originalWindow !== undefined) globalThis.window = originalWindow;
    }
  });

  test("skips preloading completely when Data Saver is enabled", async () => {
    noteScreen(false);
    let preloaded = 0;
    let paintHookCalled = false;
    let feedHookCalled = false;

    const cancel = scheduleLazyScreenPreload(
      [{ preload: async () => { preloaded += 1; } }],
      {
        isSaveData: () => true,
        waitForFeedFirst: async () => { feedHookCalled = true; },
        waitForFirstPaint: () => { paintHookCalled = true; return () => {}; },
      },
    );

    await flushMicrotasks();
    expect(feedHookCalled).toBe(false);
    expect(paintHookCalled).toBe(false);
    expect(preloaded).toBe(0);
    cancel();
  });

  test("cancels paint and idle waits cleanly when torn down before running", async () => {
    noteScreen(false);
    let preloaded = 0;
    let paintCancelled = false;
    let idleCancelled = false;
    let triggerPaint: (() => void) | undefined;
    let triggerIdle: (() => void) | undefined;

    const cancel = scheduleLazyScreenPreload(
      [{ preload: async () => { preloaded += 1; } }],
      {
        isSaveData: () => false,
        waitForFirstPaint: (cb) => {
          triggerPaint = cb;
          return () => { paintCancelled = true; };
        },
        scheduleIdle: (cb) => {
          triggerIdle = cb;
          return () => { idleCancelled = true; };
        },
      },
    );

    triggerPaint!();
    await flushMicrotasks();
    cancel();
    expect(idleCancelled).toBe(true);
    triggerIdle?.();
    expect(preloaded).toBe(0);
    expect(paintCancelled).toBe(true);
  });
});

describe("App Feed-first and lazy surface invariants", () => {
  const srcRoot = join(import.meta.dir, "..");
  const app = readFileSync(join(srcRoot, "App.tsx"), "utf8");
  const receivedShares = readFileSync(join(srcRoot, "lib/nativeShares/receivedShares.ts"), "utf8");

  test("App gates LAZY_SCREENS, /api/chat/models, and lazy ChatSlot mount behind noteScreen(onFeed)", () => {
    const notePos = app.indexOf("useEffect(() => { noteScreen(onFeed); }, [onFeed]);");
    const modelsPos = app.indexOf("fetchEnrichedChatModels(");
    const preloadPos = app.indexOf("scheduleLazyScreenPreload(LAZY_SCREENS)");
    const chatLatchPos = app.indexOf("const [chatSlotMounted, setChatSlotMounted] = useState(() => !onFeed);");
    const feedFirstSettlePos = app.indexOf("if (!isReady || !onFeed || chatSlotMounted) return;");
    expect(notePos).toBeGreaterThan(0);
    expect(modelsPos).toBeGreaterThan(notePos);
    expect(preloadPos).toBeGreaterThan(notePos);
    expect(chatLatchPos).toBeGreaterThan(notePos);
    expect(feedFirstSettlePos).toBeGreaterThan(notePos);
    expect(app).toContain("showChatSlot ? (");
    expect(app).not.toContain("if (!cancelled) setChatSlotMounted(true)");
    expect(app).not.toContain("for (const screen of LAZY_SCREENS) screen.preload()");
  });

  test("non-first-paint surfaces and share-sdk are lazy or dynamically imported", () => {
    for (const name of [
      "PricingDialog",
      "StorageFullDialog",
      "ShareLinkSurface",
      "PendingVoiceNoteSignOutDialog",
      "RecordingOverlay",
      "MicDeniedRecovery",
      "NativeSignIn",
      "LegacyConnectorKeys",
      "ModelPicker",
      "UsageIndicator",
      "PendingVoiceNotesSaver",
    ]) {
      expect(app).toMatch(new RegExp(`const ${name} = lazy\\(`));
    }
    expect(receivedShares).not.toMatch(/import\s*\{[^}]*\bopenSharedKv\b/);
    expect(receivedShares).toContain('import("./sdk")');
  });
});
