import { afterEach, describe, expect, test } from "bun:test";
import {
  __setNetworkConditionsForTests,
  backgroundSyncAllowed,
  currentNetworkConditions,
} from "./networkConditions";
import {
  inBackground,
  inForeground,
  resetLanesForTests,
  whenForegroundIdle,
} from "./requestLanes";

afterEach(() => {
  __setNetworkConditionsForTests(null);
  resetLanesForTests();
});

describe("networkConditions", () => {
  test("allows background sync on normal online connections", () => {
    expect(backgroundSyncAllowed({
      online: true,
      constrained: false,
      expensive: false,
      lowPowerMode: false,
      effectiveType: "4g",
    })).toBe(true);
  });

  test("blocks background sync when offline, in Low Data Mode, Low Power Mode, or 2g", () => {
    expect(backgroundSyncAllowed({
      online: false, constrained: false, expensive: false, lowPowerMode: false, effectiveType: "4g",
    })).toBe(false);
    expect(backgroundSyncAllowed({
      online: true, constrained: true, expensive: false, lowPowerMode: false, effectiveType: "4g",
    })).toBe(false);
    expect(backgroundSyncAllowed({
      online: true, constrained: false, expensive: false, lowPowerMode: true, effectiveType: "4g",
    })).toBe(false);
    expect(backgroundSyncAllowed({
      online: true, constrained: false, expensive: false, lowPowerMode: false, effectiveType: "2g",
    })).toBe(false);
    expect(backgroundSyncAllowed({
      online: true, constrained: false, expensive: false, lowPowerMode: false, effectiveType: "slow-2g",
    })).toBe(false);
  });

  test("respects explicit policy overrides for cellular and constrained links", () => {
    const cellular = {
      online: true, constrained: false, expensive: true, lowPowerMode: false, effectiveType: "4g" as const,
    };
    expect(backgroundSyncAllowed(cellular)).toBe(true);
    expect(backgroundSyncAllowed(cellular, { allowExpensive: false })).toBe(false);

    const lowData = {
      online: true, constrained: true, expensive: false, lowPowerMode: false, effectiveType: "4g" as const,
    };
    expect(backgroundSyncAllowed(lowData, { allowConstrained: true })).toBe(true);
  });

  test("requestLanes pauses background sync and replica idle waits in Low Data Mode, then resumes automatically", async () => {
    __setNetworkConditionsForTests({ constrained: true });
    expect(currentNetworkConditions().constrained).toBe(true);

    // Foreground work still runs immediately in Low Data Mode.
    const fg = await inForeground(async () => "user-action");
    expect(fg).toBe("user-action");

    let bgRan = false;
    let idleResolved = false;
    const bgPromise = inBackground(async () => {
      bgRan = true;
      return "synced";
    });
    const idlePromise = whenForegroundIdle().then(() => {
      idleResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(bgRan).toBe(false);
    expect(idleResolved).toBe(false);

    // Leaving Low Data Mode resumes queued background sync and replica fills.
    __setNetworkConditionsForTests({ constrained: false });
    await expect(bgPromise).resolves.toBe("synced");
    await idlePromise;
    expect(bgRan).toBe(true);
    expect(idleResolved).toBe(true);
  });
});
