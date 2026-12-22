// TrustBot's Model & runtime settings (TC-4558) for an owner's session: where the settings are kept, and how a
// provider is checked before it is saved.
//
// The settings (`trustbot/v1/config.json`, packages/core trustbot-config.ts) never hold an API key. In the owner's
// space they are sealed to the key their chat history uses, in the folder the sign-in already grants, so opening them
// needs no new approval. This device keeps a copy, which is what shows while the session does not hold that key:
// reading never asks the owner for anything; saving asks when it has to.
//
// A provider is checked by the desktop app's own process (desktop/src-tauri/src/trustbot_models.rs): a local server
// at a loopback address, or the named provider's own address, which is the only place a key is sent.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { NamedKeyEnvelope } from "@tinycloud/sdk-services/encryption/named-keys";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import {
  defaultTrustbotConfig,
  isLocalProvider,
  loopbackUrl,
  parseTrustbotConfig,
  TRUSTBOT_CONFIG_PATH,
  type TrustbotConfigV1,
  type TrustbotProvider,
} from "@tinyboilerplate/core";

import { encryptionNetworkId } from "@/lib/connectors/encryptionGrant";
import { appPlatform } from "@/lib/platform";
import { BOT_HISTORY_KEY_MAX_MS, BOT_HISTORY_KEY_PATH, isCurrentHistorySession } from "./botHistoryKey";
import { providerName } from "./botRuntime";
import { MODEL_RUNTIME_STRINGS as COPY } from "./botsStrings";
import { authorizeBotHistory, botHistoryOwnerPermissions, clearHistoryDecline } from "./historyAuthorization";
import type { ConnectionResult, ModelRuntimeApi } from "./ModelRuntimeSettings";

/** Inside the sign-in's `threads/` grant, like the rest of TrustBot's records. */
export const TRUSTBOT_CONFIG_KEY = `xyz.tinycloud.tinychat/threads/${TRUSTBOT_CONFIG_PATH}`;
export const TRUSTBOT_CONFIG_DEVICE_PREFIX = "tinychat:trustbot-config:v1:";

export type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

export interface TrustbotRuntimeApiOptions {
  /** Calls a command of the desktop app. */
  invoke?: Invoke;
  /** Asks the owner for the settings' key when the session does not hold it. */
  authorize?: (tcw: TinyCloudWeb) => Promise<void>;
  /** Whether a runner on this device actively answers TrustBot turns; until true, returns null so Model & runtime stays unmounted. */
  runnerActive?: boolean;
}

// Lazy import keeps @tauri-apps/api out of the web bundle.
const desktopInvoke: Invoke = async (command, args) => (await import("@tauri-apps/api/core")).invoke(command, args);

/** An owner's tap on Save: a decline of an earlier request does not answer this one. */
async function authorizeSave(tcw: TinyCloudWeb): Promise<void> {
  clearHistoryDecline();
  await authorizeBotHistory(tcw, undefined, undefined, { expiryMs: BOT_HISTORY_KEY_MAX_MS });
}

const deviceKey = (address: string) => `${TRUSTBOT_CONFIG_DEVICE_PREFIX}${address.toLowerCase()}`;

function readDeviceCopy(address: string): TrustbotConfigV1 | null {
  try {
    const raw = window.localStorage.getItem(deviceKey(address));
    return raw === null ? null : parseTrustbotConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeDeviceCopy(address: string, config: TrustbotConfigV1): void {
  try {
    window.localStorage.setItem(deviceKey(address), JSON.stringify(config));
  } catch { /* Storage full or disabled: the space has it. */ }
}

/** What a session's settings are stored as, where, and bound to what. */
function location(tcw: TinyCloudWeb) {
  const session = tcw.session();
  if (!session) throw new Error("trustbot_config_signed_out");
  const { address } = session;
  const chainId = session.chainId ?? 1;
  const spaceId = makePkhSpaceId(address, chainId, "applications");
  return {
    session,
    address,
    networkId: encryptionNetworkId(address, chainId),
    kv: tcw.kvForSpace(spaceId),
    aad: JSON.stringify({ owner: `did:pkh:eip155:${chainId}:${address.toLowerCase()}`, spaceId, path: TRUSTBOT_CONFIG_KEY }),
  };
}

async function load(tcw: TinyCloudWeb): Promise<TrustbotConfigV1> {
  const { address, kv, aad, networkId } = location(tcw);
  if (!tcw.hasPermissions(botHistoryOwnerPermissions(address))) return readDeviceCopy(address) ?? defaultTrustbotConfig();
  const stored = await kv.get<NamedKeyEnvelope>(TRUSTBOT_CONFIG_KEY, { prefix: "", source: "network" });
  if (!stored.ok) {
    if (stored.error.code === "KV_NOT_FOUND") return defaultTrustbotConfig();
    throw new Error("trustbot_config_unavailable");
  }
  const envelope = stored.data.data;
  if (envelope?.v !== 2 || envelope.keyPath !== BOT_HISTORY_KEY_PATH || envelope.networkId !== networkId || envelope.aad !== btoa(aad)) {
    // Not something this app wrote: the owner starts from the defaults.
    return defaultTrustbotConfig();
  }
  const opened = await tcw.keys.decrypt(envelope);
  const config = parseTrustbotConfig(JSON.parse(new TextDecoder().decode(opened)));
  writeDeviceCopy(address, config);
  return config;
}

async function save(tcw: TinyCloudWeb, next: TrustbotConfigV1, authorize: (tcw: TinyCloudWeb) => Promise<void>): Promise<TrustbotConfigV1> {
  const { session, address, kv, aad, networkId } = location(tcw);
  // Parsing keeps the known, non-secret fields only.
  const config = parseTrustbotConfig(next);
  if (!tcw.hasPermissions(botHistoryOwnerPermissions(address))) await authorize(tcw);
  const envelope = await tcw.keys.encrypt(BOT_HISTORY_KEY_PATH, new TextEncoder().encode(JSON.stringify(config)), {
    networkId, aad: new TextEncoder().encode(aad), ensureKey: true,
  });
  if (!isCurrentHistorySession(tcw, session)) throw new Error("trustbot_config_session_changed");
  const written = await kv.put(TRUSTBOT_CONFIG_KEY, envelope, { prefix: "" });
  if (!written.ok) throw new Error("trustbot_config_unsaved");
  writeDeviceCopy(address, config);
  return config;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The error code: what a command rejects with, or what `listLocalModels` throws. */
const errorCode = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The models the server at `baseUrl`, an address on this computer, offers. */
export async function listLocalModels(baseUrl: string, invoke: Invoke = desktopInvoke): Promise<string[]> {
  const base = loopbackUrl(baseUrl);
  // The command refuses it too; this one never leaves the page.
  if (!base) throw new Error("not_loopback");
  const found = await invoke("trustbot_local_models_probe", { baseUrl: base });
  return strings((found as { models?: unknown } | null)?.models);
}

/** Ollama lists a model under its full name; `llama3.2` is `llama3.2:latest`. */
const offers = (models: string[], model: string): boolean =>
  models.includes(model) || (!model.includes(":") && models.includes(`${model}:latest`));

async function test(provider: TrustbotProvider, apiKey: string | undefined, invoke: Invoke): Promise<ConnectionResult> {
  if (provider.kind === "tinycloud-hosted") return { ok: true };
  const name = providerName(provider);
  const local = isLocalProvider(provider.kind);
  let models: string[];
  try {
    models = local
      ? await listLocalModels(provider.baseUrl ?? "", invoke)
      : strings(await invoke("trustbot_provider_probe", { kind: provider.kind, apiKey: apiKey ?? "" }));
  } catch (error) {
    const code = errorCode(error);
    if (code === "not_loopback") return { ok: false, reason: COPY.badAddress };
    if (code === "refused" || code === "invalid") return { ok: false, reason: COPY.test.refused(name) };
    if (code === "unexpected") return { ok: false, reason: COPY.test.unexpected(name) };
    return { ok: false, reason: local ? COPY.test.notRunning(name) : COPY.test.unreachable(name) };
  }
  return provider.model && offers(models, provider.model)
    ? { ok: true }
    : { ok: false, reason: COPY.test.noModel(name, provider.model ?? "") };
}

/** The settings' API for this owner in the desktop app once a device runner answers turns. Null everywhere else. */
export function trustbotRuntimeApiFor(tcw: TinyCloudWeb, platform = appPlatform(), options: TrustbotRuntimeApiOptions = {}): ModelRuntimeApi | null {
  if (platform !== "tauri" || options.runnerActive !== true) return null;
  const { invoke = desktopInvoke, authorize = authorizeSave } = options;
  return {
    localRunner: true,
    load: () => load(tcw),
    save: (config) => save(tcw, config, authorize),
    test: (provider, apiKey) => test(provider, apiKey, invoke),
    listLocalModels: (baseUrl) => listLocalModels(baseUrl, invoke),
  };
}
