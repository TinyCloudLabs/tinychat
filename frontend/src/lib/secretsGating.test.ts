// TC-775 E1 — secrets gating on native OpenKey sessions.
//
// `secretsAvailable()` is the one predicate: false only for an active native
// delegation session. These tests
// pin both sides of it — unlockSecrets refuses BEFORE asking the session anything and
// isSecretsUnlocked reports locked — and that web/desktop sessions are
// untouched (the default test environment is web). The test seam
// setSecretsAvailableForTests pins the gate without mocking Capacitor.

import { afterEach, describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import {
  SECRETS_UNAVAILABLE_IN_APP_MESSAGE,
  setSecretsAvailableForTests,
  isNativeOpenKeySignIn,
} from "./openkeyNative";
import { isSecretsUnlocked, unlockSecrets } from "./connectors/connectorSecrets";

afterEach(() => {
  setSecretsAvailableForTests(null);
});

/** A session that holds the connector keys' grant or not, recording each time it is asked. */
function fakeTcw(granted = false) {
  const calls: string[] = [];
  const tcw = {
    secrets: {},
    session: () => ({ address: "0x00000000000000000000000000000000000000a1", chainId: 1 }),
    hasPermissions: () => {
      calls.push("hasPermissions");
      return granted;
    },
  } as unknown as Pick<TinyCloudWeb, "secrets" | "session" | "hasPermissions">;
  return { tcw, calls };
}

describe("secretsAvailable gate", () => {
  test("native sign-in is limited to iOS and Android", () => {
    expect(isNativeOpenKeySignIn("ios")).toBe(true);
    expect(isNativeOpenKeySignIn("android")).toBe(true);
    // Web and the Tauri desktop always have secrets.
    expect(isNativeOpenKeySignIn("web")).toBe(false);
    expect(isNativeOpenKeySignIn("tauri")).toBe(false);
  });

  test("unlockSecrets refuses on native before touching the vault", async () => {
    setSecretsAvailableForTests(false);
    const { tcw, calls } = fakeTcw();
    const result = await unlockSecrets(tcw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error?.message).toBe(SECRETS_UNAVAILABLE_IN_APP_MESSAGE);
    }
    expect(calls).toEqual([]);
  });

  test("isSecretsUnlocked reports locked on native without asking the session", () => {
    setSecretsAvailableForTests(false);
    const { tcw, calls } = fakeTcw(true);
    expect(isSecretsUnlocked(tcw)).toBe(false);
    expect(calls).toEqual([]);
  });

  test("web behaviour is unchanged by the gate", async () => {
    const { tcw, calls } = fakeTcw(true);
    const result = await unlockSecrets(tcw);
    expect(result).toEqual({ ok: true, data: undefined });
    // TC-4601: the unlock reads whether the session already holds the keys' grant, and asks nothing when it does.
    expect(calls).toEqual(["hasPermissions"]);
    expect(isSecretsUnlocked(tcw)).toBe(true);
    expect(isSecretsUnlocked(fakeTcw(false).tcw)).toBe(false);
  });
});
