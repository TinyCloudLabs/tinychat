// TC-4601 split-secrets policy: no sign-in carries the connector keys. A user's unlock asks for them in place, for an
// hour by default; every background path reads isSecretsUnlocked, which stays false until then, and never prompts.
import { afterEach, describe, expect, mock, test } from "bun:test";
import { SECRET_STEP_UP_DEFAULT_MS } from "@tinyboilerplate/core";
import type { PermissionEntry } from "@tinycloud/web-sdk";

import { setSecretsAvailableForTests } from "../openkeyNative";
import {
  CONNECTOR_SECRETS_GRANT_DECLINED_MESSAGE,
  connectorSecretsGrantMissing,
  connectorSecretsPermissions,
  ensureConnectorSecretsGrant,
  isSecretsUnlocked,
  unlockSecrets,
} from "./connectorSecrets";

const ADDRESS = "0x00000000000000000000000000000000000000A1";

afterEach(() => setSecretsAvailableForTests(null));

/** A session whose approval holds the connector keys' grant once `granted` is true, with a vault that is `open`. */
function session(options: { granted: boolean; open: boolean }) {
  const state = { ...options, unlocks: 0 };
  const tcw = {
    session: () => ({ address: ADDRESS, chainId: 1 }),
    hasPermissions: (_entries: PermissionEntry[]) => state.granted,
    secrets: {
      get isUnlocked() { return state.open; },
      unlock: async () => { state.unlocks++; state.open = true; return { ok: true, data: undefined }; },
    },
  };
  return { tcw: tcw as never, state };
}

describe("the connector keys' grant", () => {
  test("a session without it reads locked, whatever the vault says; Calendar linking's own scope reads only the vault", () => {
    const { tcw } = session({ granted: false, open: true });
    expect(connectorSecretsGrantMissing(tcw)).toBe(true);
    expect(isSecretsUnlocked(tcw)).toBe(false);
    expect(isSecretsUnlocked(tcw, "vault")).toBe(true);
    expect(isSecretsUnlocked(session({ granted: true, open: true }).tcw)).toBe(true);
  });

  test("a session that cannot say (no hasPermissions) is not held back", () => {
    const tcw = { secrets: { isUnlocked: true } } as never;
    expect(connectorSecretsGrantMissing(tcw)).toBe(false);
    expect(isSecretsUnlocked(tcw)).toBe(true);
  });

  test("a user's unlock asks once, for an hour, for exactly the connector keys, then opens the vault", async () => {
    const { tcw, state } = session({ granted: false, open: false });
    const stepUp = mock(async () => { state.granted = true; return true; });
    expect(await unlockSecrets(tcw, "connectors", { stepUp })).toEqual({ ok: true, data: undefined });
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(stepUp.mock.calls[0]).toEqual([connectorSecretsPermissions(ADDRESS), SECRET_STEP_UP_DEFAULT_MS] as never);
    expect(state.unlocks).toBe(1);
    expect(isSecretsUnlocked(tcw)).toBe(true);
  });

  test("an open vault that only lacked the grant is not unlocked again", async () => {
    const { tcw, state } = session({ granted: false, open: true });
    expect((await unlockSecrets(tcw, "connectors", { stepUp: async () => { state.granted = true; return true; } })).ok).toBe(true);
    expect(state.unlocks).toBe(0);
  });

  test("a declined ask leaves the vault closed and says why", async () => {
    const { tcw, state } = session({ granted: false, open: false });
    const result = await unlockSecrets(tcw, "connectors", { stepUp: async () => false });
    expect(result).toEqual({ ok: false, error: { code: "secrets-grant-declined", message: CONNECTOR_SECRETS_GRANT_DECLINED_MESSAGE } });
    expect(state.unlocks).toBe(0);
    expect(await ensureConnectorSecretsGrant(tcw, { stepUp: async () => { throw new Error("one_apps_owner_changed"); } })).toBe(false);
  });

  test("a caller may ask for longer; a session that holds the grant is asked nothing", async () => {
    const { tcw, state } = session({ granted: false, open: false });
    const stepUp = mock(async () => { state.granted = true; return true; });
    expect(await ensureConnectorSecretsGrant(tcw, { stepUp, expiryMs: 24 * 60 * 60_000 })).toBe(true);
    expect(stepUp.mock.calls[0]![1]).toBe(24 * 60 * 60_000);
    expect(await ensureConnectorSecretsGrant(tcw, { stepUp })).toBe(true);
    expect(stepUp).toHaveBeenCalledTimes(1);
  });

  test("Calendar linking's unlock asks for no connector key", async () => {
    const { tcw, state } = session({ granted: false, open: false });
    const stepUp = mock(async () => true);
    expect((await unlockSecrets(tcw, "vault", { stepUp })).ok).toBe(true);
    expect(stepUp).not.toHaveBeenCalled();
    expect(state.unlocks).toBe(1);
  });

  test("a native session is refused before anything is asked", async () => {
    setSecretsAvailableForTests(false);
    const { tcw } = session({ granted: false, open: false });
    const stepUp = mock(async () => true);
    expect((await unlockSecrets(tcw, "connectors", { stepUp })).ok).toBe(false);
    expect(stepUp).not.toHaveBeenCalled();
  });
});
