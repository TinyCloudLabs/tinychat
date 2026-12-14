import { describe, expect, test } from "bun:test";

import { BROWSER_CLOSED_GRACE_MS, parseNativeOAuthReturn } from "../connectors/googleOAuthNative";
import { fakePorts, fakeTimers, flush } from "../connectors/nativeOAuth.fixture";
import { holdShareLinkUrl, shareLinkId } from "../nativeShares/link";
import { authorizeVoiceprintMobile } from "./voiceprintMobile";

const REDIRECT = "xyz.tinycloud.exo://oauth/voiceprints";
const STATE = "a".repeat(43);
const ISSUER = "https://api.openkey.so/api/auth";
const AUTHORIZE = `${ISSUER}/oauth2/authorize?${new URLSearchParams({ redirect_uri: REDIRECT, state: STATE })}`;
const RETURN = `${REDIRECT}?state=${STATE}&code=abc%2B%2F%3D&iss=${encodeURIComponent(ISSUER)}`;

function start(ports = fakePorts()) {
  const timers = fakeTimers();
  const result = authorizeVoiceprintMobile(AUTHORIZE, STATE, ports, timers);
  return { ports, timers, result };
}

describe("voiceprint authorization in the phone app", () => {
  test("ignores unrelated, forged and ambiguous returns, then accepts the exact callback once", async () => {
    const { ports, timers, result } = start();
    await flush();
    expect(ports.events.at(-1)).toBe(`open:${AUTHORIZE}`);
    expect(ports.listeners()).toBe(2);
    for (const url of [
      RETURN.replace("xyz.tinycloud.exo:", "xyz.tinycloud.exo.evil:"),
      RETURN.replace("//oauth/", "//other/"),
      RETURN.replace("/voiceprints?", "/voiceprints/?"),
      RETURN.replace("/voiceprints?", "/extra/../voiceprints?"),
      RETURN.replace("/voiceprints?", "/google?"),
      RETURN.replace("//oauth/voiceprints", "//openkey/callback"),
      RETURN.replace(STATE, STATE.toUpperCase()),
      `${REDIRECT}?state=stale&error=access_denied`,
      `${REDIRECT}?code=missing-state`,
      `${REDIRECT}?state=${STATE}&code=`,
      `${RETURN}&state=${STATE}`,
      `${RETURN}&code=other`,
      `${RETURN}#fragment`,
      `${RETURN}&iss=${ISSUER}`,
      RETURN.replace(encodeURIComponent(ISSUER), "other"),
    ]) ports.openUrl(url);
    expect(ports.listeners()).toBe(2);
    // Android may report the Custom Tab closing just before appUrlOpen.
    ports.closeTab();
    expect(timers.delays).toEqual([180_000, BROWSER_CLOSED_GRACE_MS]);
    ports.openUrl(RETURN);
    ports.openUrl(`${REDIRECT}?state=${STATE}&code=replay`);
    expect(await result).toBe("abc+/=");
    expect(ports.listeners()).toBe(0);
    expect(ports.closeCalls).toBe(1);
    expect(timers.delays).toEqual([]);
  });

  test.each(["", "&code=unexpected"])("rejects denial%s without exposing provider details", async (extra) => {
    const { ports, timers, result } = start();
    await flush();
    ports.openUrl(`${REDIRECT}?state=${STATE}&error=access_denied&error_description=private${extra}`);
    await expect(result).rejects.toThrow(/^OpenKey authorization was not approved\.$/);
    expect(ports.listeners()).toBe(0);
    expect(ports.closeCalls).toBe(1);
    expect(timers.delays).toEqual([]);
  });

  test("closing without a callback cancels after the grace period", async () => {
    const { ports, timers, result } = start();
    await flush();
    ports.closeTab();
    timers.fire(BROWSER_CLOSED_GRACE_MS);
    await expect(result).rejects.toThrow(/not approved/);
    expect(ports.listeners()).toBe(0);
    expect(timers.delays).toEqual([]);
  });

  test("timeout dismisses the browser and stops listening, even if dismissal fails", async () => {
    const { ports, timers, result } = start(fakePorts({ closeRejects: true }));
    await flush();
    timers.fire(180_000);
    ports.openUrl(RETURN);
    await expect(result).rejects.toThrow(/timed out/);
    expect(ports.listeners()).toBe(0);
    expect(ports.closeCalls).toBe(1);
    expect(timers.delays).toEqual([]);
  });

  test("timeout removes a registered listener immediately and the late listener when it arrives", async () => {
    const ports = fakePorts();
    const gate = Promise.withResolvers<void>();
    const registerClosed = ports.onBrowserClosed;
    ports.onBrowserClosed = async (listener) => {
      await gate.promise;
      return registerClosed(listener);
    };
    const { timers, result } = start(ports);
    await flush();
    expect(ports.listeners()).toBe(1);
    timers.fire(180_000);
    await expect(result).rejects.toThrow(/timed out/);
    expect(ports.listeners()).toBe(0);
    gate.resolve();
    await flush();
    expect(ports.listeners()).toBe(0);
    expect(ports.events).not.toContain(`open:${AUTHORIZE}`);
  });

  test("a browser failure is sanitized and clears the deadline", async () => {
    const { result, timers, ports } = start(fakePorts({ openFails: true }));
    await expect(result).rejects.toThrow(/^Could not open the system browser for OpenKey\.$/);
    expect(ports.listeners()).toBe(0);
    expect(timers.delays).toEqual([]);
  });
});

describe("voiceprint deep-link routing", () => {
  test("the share and Google handlers do not consume a voiceprint callback", () => {
    expect(shareLinkId(RETURN)).toBeNull();
    expect(holdShareLinkUrl(RETURN)).toBeNull();
    const tagged = `native.${STATE}`;
    expect(parseNativeOAuthReturn(`${REDIRECT}?state=${tagged}&code=x`, tagged)).toBeNull();
  });
});
