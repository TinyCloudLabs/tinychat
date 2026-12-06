import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FIREFLIES, GMEET, GRANOLA, fakeTcw, withNamedKeyWrites } from "@/test/masterKeyTcw";
import { masterKeyNudgeEnabled } from "./flag";
import { probeMasterKeyData } from "./probe";

let restore: () => void;
beforeEach(() => { restore = withNamedKeyWrites(); });
afterEach(() => restore());

describe("probeMasterKeyData", () => {
  test("one key on the whole network is enough to be legacy", async () => {
    const { tcw } = fakeTcw({ states: { [FIREFLIES]: "current", [GRANOLA]: "absent", [GMEET]: "legacy" } });
    expect(await probeMasterKeyData(tcw)).toBe("legacy");
  });

  test("current and absent keys are clean", async () => {
    const { tcw } = fakeTcw({ states: { [FIREFLIES]: "current", [GRANOLA]: "absent", [GMEET]: "current" } });
    expect(await probeMasterKeyData(tcw)).toBe("clean");
  });

  test("a key that does not answer is unknown, never clean, and a legacy key beside it still shows", async () => {
    expect(await probeMasterKeyData(fakeTcw({ states: { [FIREFLIES]: "current", [GRANOLA]: "boom", [GMEET]: "absent" } }).tcw)).toBe("unknown");
    expect(await probeMasterKeyData(fakeTcw({ states: { [FIREFLIES]: "boom", [GRANOLA]: "legacy" } }).tcw)).toBe("legacy");
  });

  test("the probe never asks for an approval", async () => {
    const { tcw, log } = fakeTcw();
    await probeMasterKeyData(tcw);
    expect(log.requests).toEqual([]);
    expect(log.reseals).toBe(0);
    expect(log.probes).toBe(3);
  });
});

test("the nudge is off unless the build variable is exactly true", () => {
  const env = import.meta.env as Record<string, unknown>;
  const previous = env.VITE_MASTER_KEY_NUDGE;
  try {
    delete env.VITE_MASTER_KEY_NUDGE;
    expect(masterKeyNudgeEnabled()).toBe(false);
    env.VITE_MASTER_KEY_NUDGE = "1";
    expect(masterKeyNudgeEnabled()).toBe(false);
    env.VITE_MASTER_KEY_NUDGE = "true";
    expect(masterKeyNudgeEnabled()).toBe(true);
  } finally {
    if (previous === undefined) delete env.VITE_MASTER_KEY_NUDGE; else env.VITE_MASTER_KEY_NUDGE = previous;
  }
});
