// Starts and stops regular bots on a sandbox host. Each launch: acquires the bot's sandbox, makes a new bridge token
// and a new gateway token, registers the gateway token for the bot, arms the bridge through `exec`, connects to it and
// runs OMP's RPC through the RPC client from bots/.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { Sandbox, SandboxLauncher } from "../../bots/src/bot";
import { type BotLayout, botRole } from "../../bots/src/layout";
import { SANDBOX_SESSION_DIR } from "../../bots/src/oci";
import { configYml } from "../../bots/src/sandbox";
import { RpcChannel } from "../../bots/src/rpc";
import { MAIN_BOT_NAME } from "../../bots/src/owner";
import { isRecord } from "../../bots/src/guards";
import {
  BOT_WRITABLE_STATE_FILES,
  type SovereignContentFile,
  type SovereignStateStore,
} from "../../bots/src/sovereign-state";
import { sha256Hex } from "../../bots/src/tcap/index";
import { type BridgeConnection, connectBridge } from "./bridge-client";
import type { GatewayControl } from "./gateway-front";
import { sandboxIdFor, type SandboxProvider } from "./provider";

export const BRIDGE_PORT = 7070;

export interface LauncherOptions {
  model: string;
  /** The gateway's origin as sandboxes reach it, e.g. http://bots-regular-gateway.bots-regular.svc:8081. */
  gatewayOrigin: string;
  /** The command that arms the bridge, run in the sandbox with the tokens in its environment. */
  armCommand: string;
  /** How often a running sandbox is touched. */
  touchMs: number;
  /** Waking or creating a sandbox, arming its bridge and OMP's ready, together. */
  startTimeoutMs: number;
  /** Optional sovereign state sync command executed inside the sandbox (hydrate on acquire, harvest on snapshot/sleep). */
  stateSyncCommand?: string;
  /** Optional host-side authoritative sovereign state store paired with `stateSyncCommand`. */
  sovereignState?: SovereignStateStore;
}

const HARVEST_PREFIX = "__TCAP_STATE_HARVEST__:";
const ENV_CHUNK_CHARS = 48 * 1024;
const MAX_HARVEST_OUTPUT_BYTES = 1024 * 1024;

function chunkBase64Env(payload: string): Record<string, string> {
  const b64 = Buffer.from(payload, "utf8").toString("base64");
  const env: Record<string, string> = {};
  let chunks = 0;
  for (let offset = 0; offset < b64.length; offset += ENV_CHUNK_CHARS) {
    env[`BOT_STATE_CHUNK_${chunks}`] = b64.slice(offset, offset + ENV_CHUNK_CHARS);
    chunks++;
  }
  env.BOT_STATE_CHUNKS = String(chunks);
  return env;
}

function log(event: string, botId: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ bots: event, bot: botId.slice(0, 12), ...extra }));
}

export class RegularLauncher implements SandboxLauncher {
  readonly #provider: SandboxProvider;
  readonly #gateway: GatewayControl;
  readonly #options: LauncherOptions;

  constructor(provider: SandboxProvider, gateway: GatewayControl, options: LauncherOptions) {
    this.#provider = provider;
    this.#gateway = gateway;
    this.#options = options;
  }

  /** The bot has run: its marker file holds its sandbox id. */
  hasState(layout: BotLayout): boolean {
    return existsSync(layout.stateSnapshot);
  }

  /** Always false: a sandbox that did not sleep is left to the host's sweeper. */
  leftover(): boolean {
    return false;
  }

  /** No mounts on the service's machine. */
  mountPoints(): string[] {
    return [];
  }

  provenance(layout: BotLayout): Promise<unknown> {
    return this.#gateway.receipts(layout.botId);
  }

  /** Deletes the bot's sandbox and its snapshots, and drops its gateway token. */
  async removeState(layout: BotLayout): Promise<void> {
    await this.#provider.destroy(sandboxIdFor(layout.botId));
    await this.#gateway.drop(layout.botId);
  }

  async launch(layout: BotLayout, botName: string = MAIN_BOT_NAME): Promise<Sandbox> {
    const id = sandboxIdFor(layout.botId);
    const deadline = Date.now() + this.#options.startTimeoutMs;
    const bridgeToken = randomBytes(32).toString("hex");
    const gatewayToken = randomBytes(32).toString("hex");
    // Created first, so deleteBot finds a directory for any bot that may have a sandbox.
    mkdirSync(layout.dataDir, { recursive: true, mode: 0o700 });
    let connection: BridgeConnection | undefined;
    let touches: Timer | undefined;
    let teardown: Promise<void> | undefined;
    let acquired = false;
    const harvest = async () => {
      if (!acquired) return;
      await this.#harvestSandbox(id, layout);
    };
    const destroy = () =>
      (teardown ??= (async () => {
        clearInterval(touches);
        connection?.close();
        await Promise.race([connection?.closed, Bun.sleep(5000)]);
        await harvest().catch(() => {});
        await this.#provider.sleep(id).then(
          () => log("asleep", layout.botId),
          error => log("sleep_failed", layout.botId, { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" }),
        );
        await this.#gateway.drop(layout.botId).catch(() => {});
      })());
    try {
      await this.#gateway.register(layout.botId, gatewayToken, layout.ownerId);
      await this.#provider.acquire(id, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
      acquired = true;
      writeFileSync(layout.stateSnapshot, id, { mode: 0o600 });
      // Hydrate validated sovereign state before arming OMP so files exist in /root/bot/sovereign/ at boot.
      await this.#hydrateSandbox(id, layout);
      const armed = await this.#provider.exec(id, this.#options.armCommand, {
        BOT_BRIDGE_TOKEN: bridgeToken,
        BOT_TOKEN: gatewayToken,
        BOT_GATEWAY_URL: `${this.#options.gatewayOrigin}/bots/${layout.botId}/v1`,
        BOT_MODEL: this.#options.model,
        BOT_ROLE: botRole(layout),
        BOT_OMP_CONFIG: Buffer.from(configYml()).toString("base64"),
        BOT_NAME: botName,
      }, 30);
      if (armed.exitCode !== 0) throw new Error("bridge not armed");
      const open = await connectBridge(await this.#provider.endpoint(id, BRIDGE_PORT), bridgeToken, deadline);
      connection = open;
      touches = setInterval(() => {
        this.#provider.touch(id).catch(() => log("touch_failed", layout.botId));
      }, this.#options.touchMs);
      const rpc = new RpcChannel(line => open.send(line), open.output);
      const exited = Promise.race([rpc.closed, open.closed]).then(() => destroy()).catch(() => {});
      await rpc.ready(Math.max(1, deadline - Date.now()));
      await rpc.request({ type: "set_event_filter", events: ["message_update", "message_end"], messageUpdates: "delta" });
      await rpc.request(
        { type: "open_session", sessionDir: SANDBOX_SESSION_DIR, provider: "tinycloud", modelId: this.#options.model },
        Math.max(1, deadline - Date.now()),
      );
      return {
        nextId: () => rpc.nextId(),
        request: (command, timeoutMs) => rpc.request(command, timeoutMs),
        onFrame: listener => rpc.onFrame(listener),
        exited,
        refreshEgress: () => this.#gateway.register(layout.botId, gatewayToken, layout.ownerId),
        // Harvest validated sovereign state on settled turns; the sandbox host persists full files on sleep.
        snapshot: async () => { await harvest().catch(() => {}); },
        stop: destroy,
      };
    } catch (error) {
      await destroy();
      throw error;
    }
  }

  async #hydrateSandbox(id: string, layout: BotLayout): Promise<void> {
    const command = this.#options.stateSyncCommand;
    const store = this.#options.sovereignState;
    if (!command || !store) return;
    const authoritative = store.readAuthoritativeFiles(layout);
    const files: Partial<Record<SovereignContentFile, string | null>> = { ...authoritative };
    // Ensure a missing owner laws.md cannot be spoofed by a stale sandbox file.
    if (files["laws.md"] === undefined) files["laws.md"] = null;
    const payload = JSON.stringify({ files });
    const res = await this.#provider.exec(
      id,
      command,
      { BOT_STATE_SYNC_OP: "hydrate", ...chunkBase64Env(payload) },
      30,
    );
    if (res.exitCode !== 0) {
      log("sovereign_hydrate_failed", layout.botId, { exitCode: res.exitCode });
    }
  }

  async #harvestSandbox(id: string, layout: BotLayout): Promise<void> {
    const command = this.#options.stateSyncCommand;
    const store = this.#options.sovereignState;
    if (!command || !store) return;
    const authoritative = store.readAuthoritativeFiles(layout);
    const env: Record<string, string> = {
      BOT_STATE_SYNC_OP: "harvest",
      ...(authoritative["laws.md"] !== undefined ? { BOT_LAWS_SHA256: sha256Hex(authoritative["laws.md"]) } : {}),
    };
    const res = await this.#provider.exec(id, command, env, 30);
    if (res.exitCode !== 0 || Buffer.byteLength(res.output, "utf8") > MAX_HARVEST_OUTPUT_BYTES) {
      log("sovereign_harvest_failed", layout.botId, { exitCode: res.exitCode });
      return;
    }
    const line = res.output.split("\n").find(entry => entry.startsWith(HARVEST_PREFIX));
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(line.slice(HARVEST_PREFIX.length).trim(), "base64").toString("utf8"));
    } catch {
      log("sovereign_harvest_invalid", layout.botId);
      return;
    }
    if (!isRecord(parsed) || !isRecord(parsed.files)) return;
    if (parsed.lawsTampered === true) {
      log("sovereign_laws_tamper_discarded", layout.botId);
    }
    // Defense in depth: only forward bot-writable filenames; host store re-validates size, schema, and hasRawSecret.
    const candidate: Record<string, unknown> = {};
    for (const file of BOT_WRITABLE_STATE_FILES) {
      if (Object.hasOwn(parsed.files, file)) candidate[file] = parsed.files[file];
    }
    if (Object.hasOwn(parsed.files, "laws.md")) {
      log("sovereign_laws_tamper_discarded", layout.botId);
    }
    store.ingestHarvestedFiles(layout, candidate);
  }
}
