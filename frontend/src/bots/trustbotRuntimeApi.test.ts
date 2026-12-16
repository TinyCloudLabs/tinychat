// TC-4558: where TrustBot's Model & runtime settings are kept, what opening them asks for, and how a provider is
// checked before it is saved.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { defaultTrustbotConfig, TRUSTBOT_CONFIG_PATH, type TrustbotConfigV1 } from "@tinyboilerplate/core";

import { installDom } from "@/test/dom";
import { BOT_HISTORY_KEY_PATH } from "./botHistoryKey";
import { listLocalModels, TRUSTBOT_CONFIG_DEVICE_PREFIX, TRUSTBOT_CONFIG_KEY, trustbotRuntimeApiFor, type Invoke } from "./trustbotRuntimeApi";

const ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const SECRET = "sk-ant-very-secret";
const LOCAL: TrustbotConfigV1 = {
  ...defaultTrustbotConfig(),
  provider: { kind: "local-ollama", preset: "ollama", model: "qwen3:8b", baseUrl: "http://127.0.0.1:11434" },
  offlineFallback: "wait-for-device",
};

let restore: (() => void) | undefined;
beforeEach(() => { restore = installDom(); });
afterEach(() => { restore?.(); restore = undefined; });

/** A session whose keys seal by reversing base64, so a stored envelope's plaintext is not readable as it is. */
function session(options: { holdsKey?: boolean; address?: string; records?: Map<string, unknown>; getError?: string; putFails?: boolean } = {}) {
  const records = options.records ?? new Map<string, unknown>();
  const state = { holdsKey: options.holdsKey ?? true, authorized: 0, opened: 0, gets: 0 };
  const current = { address: options.address ?? ADDRESS, chainId: 1, sessionKey: "k", siwe: "s" };
  const flip = (text: string) => [...text].reverse().join("");
  const tcw = {
    session: () => current,
    hasPermissions: () => state.holdsKey,
    kvForSpace: (spaceId: string) => ({
      get: async (key: string) => {
        state.gets++;
        if (options.getError) return { ok: false, error: { code: options.getError } };
        const id = `${spaceId} ${key}`;
        return records.has(id) ? { ok: true, data: { data: records.get(id) } } : { ok: false, error: { code: "KV_NOT_FOUND" } };
      },
      put: async (key: string, value: unknown) => {
        if (options.putFails) return { ok: false, error: { code: "KV_WRITE_FAILED" } };
        records.set(`${spaceId} ${key}`, JSON.parse(JSON.stringify(value)));
        return { ok: true };
      },
    }),
    keys: {
      encrypt: async (keyPath: string, plaintext: Uint8Array, sealed: { networkId: string; aad: Uint8Array; ensureKey: boolean }) => {
        expect(sealed.ensureKey).toBe(true);
        return { v: 2, keyPath, networkId: sealed.networkId, aad: btoa(new TextDecoder().decode(sealed.aad)), ciphertext: flip(btoa(new TextDecoder().decode(plaintext))) };
      },
      decrypt: async (envelope: { ciphertext: string }) => {
        state.opened++;
        return new TextEncoder().encode(atob(flip(envelope.ciphertext)));
      },
    },
  } as unknown as TinyCloudWeb;
  const authorize = async () => { state.authorized++; state.holdsKey = true; };
  const api = (invoke?: Invoke) => trustbotRuntimeApiFor(tcw, "tauri", { authorize, runnerActive: true, ...(invoke ? { invoke } : {}) })!;
  return { tcw, records, state, api };
}

const never: Invoke = async () => { throw new Error("not called"); };

describe("where it is offered", () => {
  test("only the desktop app when a device runner actively answers turns", () => {
    const { tcw } = session();
    for (const platform of ["web", "ios", "android"] as const) {
      expect(trustbotRuntimeApiFor(tcw, platform)).toBeNull();
      expect(trustbotRuntimeApiFor(tcw, platform, { runnerActive: true })).toBeNull();
    }
    expect(trustbotRuntimeApiFor(tcw, "tauri")).toBeNull();
    expect(trustbotRuntimeApiFor(tcw, "tauri", { runnerActive: false })).toBeNull();
    const active = trustbotRuntimeApiFor(tcw, "tauri", { runnerActive: true });
    expect(active).toMatchObject({ localRunner: true });
    expect("answersFrom" in active!).toBe(false);
  });
});

describe("the settings", () => {
  test("are TinyCloud's hosted model until something is saved", async () => {
    expect(await session().api().load()).toEqual(defaultTrustbotConfig());
  });

  test("are sealed to the history key, in the folder the sign-in grants, and read back on another device", async () => {
    const mac = session();
    expect(await mac.api().save(LOCAL)).toEqual(LOCAL);
    expect(TRUSTBOT_CONFIG_KEY).toBe(`xyz.tinycloud.tinychat/threads/${TRUSTBOT_CONFIG_PATH}`);
    const [[id, stored]] = [...mac.records] as [[string, { keyPath: string; aad: string }]];
    expect(id).toEndWith(`:applications ${TRUSTBOT_CONFIG_KEY}`);
    expect(stored.keyPath).toBe(BOT_HISTORY_KEY_PATH);
    expect(JSON.parse(atob(stored.aad))).toMatchObject({ path: TRUSTBOT_CONFIG_KEY, owner: `did:pkh:eip155:1:${ADDRESS.toLowerCase()}` });
    expect(JSON.stringify(stored)).not.toContain("qwen3");

    window.localStorage.clear();
    expect(await session({ records: mac.records }).api().load()).toEqual(LOCAL);
  });

  test("never hold a key, in the space or on the device", async () => {
    const { api, records } = session();
    const provider = { kind: "anthropic", model: "claude-x", apiKey: SECRET } as never;
    const saved = await api().save({ ...defaultTrustbotConfig(), provider, apiKey: SECRET } as never);
    expect(saved.provider).toEqual({ kind: "anthropic", model: "claude-x" });
    const envelope = [...records.values()][0] as { ciphertext: string };
    expect(atob([...envelope.ciphertext].reverse().join(""))).not.toContain(SECRET);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(SECRET);
  });

  test("opening them never asks the owner: without the key this device's copy shows, and the space is not read", async () => {
    const first = session();
    await first.api().save(LOCAL);
    const later = session({ holdsKey: false, records: first.records });
    expect(await later.api().load()).toEqual(LOCAL);
    expect(later.state).toMatchObject({ authorized: 0, opened: 0, gets: 0 });
    // Another account on this device has its own.
    expect(await session({ holdsKey: false, address: "0x0000000000000000000000000000000000000b0b" }).api().load()).toEqual(defaultTrustbotConfig());
  });

  test("saving asks for the key once, when the session does not hold it", async () => {
    const { api, state } = session({ holdsKey: false });
    await api().save(LOCAL);
    await api().save(defaultTrustbotConfig());
    expect(state.authorized).toBe(1);
  });

  test("a declined request or a failed write saves nothing", async () => {
    const declined = session({ holdsKey: false });
    const api = trustbotRuntimeApiFor(declined.tcw, "tauri", { runnerActive: true, authorize: async () => { throw new Error("declined"); } })!;
    await expect(api.save(LOCAL)).rejects.toThrow("declined");
    await expect(session({ putFails: true }).api().save(LOCAL)).rejects.toThrow("trustbot_config_unsaved");
    expect(declined.records.size).toBe(0);
    expect(window.localStorage.getItem(`${TRUSTBOT_CONFIG_DEVICE_PREFIX}${ADDRESS.toLowerCase()}`)).toBeNull();
  });

  test("a read that fails is an error, not the defaults; a record from elsewhere is the defaults", async () => {
    await expect(session({ getError: "KV_TIMEOUT" }).api().load()).rejects.toThrow("trustbot_config_unavailable");
    const first = session();
    await first.api().save(LOCAL);
    const [id, stored] = [...first.records][0] as [string, Record<string, unknown>];
    for (const change of [{ v: 1 }, { keyPath: "secrets/other" }, { aad: btoa("{}") }, { networkId: "urn:other" }]) {
      const other = session({ records: new Map([[id, { ...stored, ...change }]]) });
      expect(await other.api().load()).toEqual(defaultTrustbotConfig());
      expect(other.state.opened).toBe(0);
    }
  });
});

describe("checking a local model", () => {
  const ollama = LOCAL.provider;
  const answering = (models: string[], calls: unknown[] = []): Invoke => async (command, args) => {
    calls.push([command, args]);
    return { server: "ollama", models };
  };

  test("asks the desktop app for the server's models, and needs the one named", async () => {
    const calls: unknown[] = [];
    expect(await session().api(answering(["qwen3:8b"], calls)).test(ollama, undefined)).toEqual({ ok: true });
    expect(calls).toEqual([["trustbot_local_models_probe", { baseUrl: "http://127.0.0.1:11434" }]]);
    expect(await session().api(answering(["llama3.2:latest"])).test({ ...ollama, model: "llama3.2" }, undefined)).toEqual({ ok: true });
    expect(await session().api(answering(["other:1b"])).test(ollama, undefined))
      .toEqual({ ok: false, reason: "Ollama doesn't offer a model named qwen3:8b." });
  });

  test("an address off this computer never reaches the desktop app", async () => {
    for (const baseUrl of ["http://192.168.1.10:11434", "http://localhost:11434", "https://example.com", "http://127.0.0.1@example.com", ""]) {
      await expect(listLocalModels(baseUrl, never)).rejects.toThrow("not_loopback");
      expect(await session().api(never).test({ ...ollama, baseUrl }, undefined)).toMatchObject({ ok: false, reason: expect.stringContaining("on this computer") });
    }
  });

  test.each([
    ["unreachable", "Ollama isn't answering at that address."],
    ["unexpected", "Ollama didn't answer with a list of models."],
    ["not_loopback", "Use an address on this computer, like http://127.0.0.1:11434."],
    ["something else", "Ollama isn't answering at that address."],
  ])("%s", async (code, reason) => {
    expect(await session().api(async () => { throw code; }).test(ollama, undefined)).toEqual({ ok: false, reason });
  });

  test("lists nothing from an answer of another shape", async () => {
    for (const answer of [null, {}, { models: "x" }, { models: [1, "a", null] }]) {
      expect(await listLocalModels("http://127.0.0.1:8080", async () => answer)).toEqual(answer && Array.isArray((answer as { models?: unknown }).models) ? ["a"] : []);
    }
  });
});

describe("checking the owner's own account", () => {
  const anthropic = { kind: "anthropic", model: "claude-x" } as const;

  test("the key goes to the provider check and nowhere else", async () => {
    const calls: unknown[] = [];
    const { api, records } = session();
    const result = await api(async (command, args) => { calls.push([command, args]); return ["claude-x"]; }).test(anthropic, SECRET);
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([["trustbot_provider_probe", { kind: "anthropic", apiKey: SECRET }]]);
    expect(records.size).toBe(0);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(SECRET);
  });

  test.each([
    ["refused", "Anthropic didn't accept that key."],
    ["invalid", "Anthropic didn't accept that key."],
    ["unreachable", "Anthropic isn't answering."],
    ["unexpected", "Anthropic didn't answer with a list of models."],
  ])("%s", async (code, reason) => {
    const result = await session().api(async () => { throw code; }).test(anthropic, SECRET);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test("a model the account doesn't have", async () => {
    expect(await session().api(async () => ["claude-y"]).test(anthropic, SECRET))
      .toEqual({ ok: false, reason: "Anthropic doesn't offer a model named claude-x." });
  });
});

test("TinyCloud's hosted model needs no check", async () => {
  expect(await session().api(never).test({ kind: "tinycloud-hosted" }, undefined)).toEqual({ ok: true });
});
