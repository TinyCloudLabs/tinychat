import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotManager, type TurnSink } from "../../../bots/src/bot";
import { Gateway } from "../../../bots/src/gateway";
import { OwnerManifests } from "../../../bots/src/manifest";
import { INTERNAL_SYSTEM_OWNER, TCAP_CAPABILITIES_PATH } from "../../../bots/src/server";
import { signedCallHeader } from "../../../bots/src/signed-call";
import { createSovereignStateHook, SovereignStateStore } from "../../../bots/src/sovereign-state";
import { createSovereignStateHandler, wrapWithStateHydrationGate } from "../../../bots/src/sovereign-state-routes";
import { sha256Hex } from "../../../bots/src/tcap/index";
import { regularApp } from "../app";
import { type GatewayControl, sandboxFetch } from "../gateway-front";
import { STATE_SYNC_COMMAND } from "../gke-provider";
import { RegularLauncher } from "../launcher";
import { LocalProvider } from "../local-provider";
import { sandboxIdFor } from "../provider";

const HERE = import.meta.dir;
const FAKE_AGENT = ["bun", join(HERE, "..", "..", "test", "fake-agent.ts")];
const ARM = `bun ${join(HERE, "..", "..", "sandbox", "arm.ts")}`;
const STATE_SYNC = `bun ${join(HERE, "..", "..", "sandbox", "state-sync.ts")}`;
const OWNER_DID = "did:pkh:eip155:1:0x00000000000000000000000000000000000000cc";
const SECRET = "r".repeat(64);

interface RegularSovereignRuntime {
  root: string;
  roots: { dataRoot: string; runRoot: string; egressRoot: string };
  local: LocalProvider;
  sovereign: SovereignStateStore;
  launcher: RegularLauncher;
  bots: BotManager;
  manifest: OwnerManifests;
  app: (req: Request) => Promise<Response>;
  close(): Promise<void>;
}

let runtime: RegularSovereignRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

function startSovereignRegularRuntime(): RegularSovereignRuntime {
  const root = mkdtempSync(join(tmpdir(), "bots-regular-sovereign-"));
  const roots = { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "run", "egress") };
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: [{ id: "test-model" }] }) });
  const gateway = new Gateway({
    egressRoot: join(root, "egress"),
    modelKey: "test-key",
    upstream: `http://127.0.0.1:${upstream.port}`,
    models: ["test-model"],
    maxTokens: 1024,
    botDailyTokens: 1000,
    globalDailyTokens: 10_000,
    maxBodyBytes: 65536,
    maxResponseBytes: 65536,
    connectTimeoutMs: 1000,
    totalTimeoutMs: 1000,
    bodyTimeoutMs: 1000,
    budgetFile: join(root, "budget.json"),
  });
  const toSandbox = sandboxFetch(gateway);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => toSandbox(req) });
  const control: GatewayControl = {
    register: async (botId, token, owner) => gateway.setToken(botId, token, owner),
    drop: async botId => gateway.dropToken(botId),
    receipts: async () => [],
  };

  const local = new LocalProvider(join(root, "host"), FAKE_AGENT);
  const sovereign = new SovereignStateStore();
  const launcher = new RegularLauncher(local, control, {
    model: "test-model",
    gatewayOrigin: `http://127.0.0.1:${server.port}`,
    armCommand: ARM,
    stateSyncCommand: STATE_SYNC,
    sovereignState: sovereign,
    touchMs: 50,
    startTimeoutMs: 20_000,
  });
  const bots = new BotManager(
    launcher,
    roots,
    {
      idleMs: 60_000,
      turnTimeoutMs: 15_000,
      maxTurnBytes: 65536,
      stateHook: createSovereignStateHook(sovereign, {
        hasLegacyState: layout => launcher.hasState(layout),
        harvest: () => {},
      }),
    },
    4,
  );
  const manifest = new OwnerManifests(join(root, "owners"));
  const inner = regularApp({
    secret: SECRET,
    accounts: new Set([OWNER_DID.slice(-42)]),
    bots,
    manifest,
    stateHandler: createSovereignStateHandler({ store: sovereign, roots }),
  });
  const app = wrapWithStateHydrationGate(inner, {
    secret: SECRET,
    accounts: new Set([OWNER_DID.slice(-42)]),
    environment: "regular",
    manifest,
    roots,
    store: sovereign,
    hasLocalState: layout => launcher.hasState(layout),
  });

  return {
    root,
    roots,
    local,
    sovereign,
    launcher,
    bots,
    manifest,
    app,
    async close() {
      await bots.stopAll();
      await local.close();
      void server.stop(true);
      void upstream.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function sendMessage(bot: ReturnType<BotManager["forOwner"]>, text: string): Promise<string> {
  let reply = "";
  const sink: TurnSink = {
    status() {},
    delta: chunk => { reply += chunk; },
    done() {},
    error(code) { reply += `[error:${code}]`; },
  };
  await bot.send(text, sink, OWNER_DID);
  return reply;
}

describe("bots-regular sovereign state hydration, harvest, and hostile-sandbox defenses", () => {
  test("hydrates sovereign files into sandbox on acquire, discards laws.md tampering, blocks symlinks/hardlinks/secrets, and harvests before sleep", async () => {
    runtime = startSovereignRegularRuntime();
    const bot = runtime.bots.forOwner(OWNER_DID);
    const id = sandboxIdFor(bot.layout.botId);

    // Seed authoritative sovereign state (including > 48 KiB checkpoint to exercise multi-chunk env hydration).
    const ownerLaws = "- Never email external contacts without explicit confirmation.";
    const bigCheckpoint = JSON.stringify({ step: 7, summary: "x".repeat(52 * 1024) });
    runtime.sovereign.applyHydration(bot.layout, {
      owner: OWNER_DID,
      files: {
        "laws.md": ownerLaws,
        "memory.md": "Owner works in Oslo.",
        "checkpoint.json": bigCheckpoint,
      },
    });

    // Wake sandbox via turn -> prompt includes framed sovereign state with memory != approval.
    const firstReply = await sendMessage(bot, "check status");
    expect(firstReply).toContain("memory != approval");
    expect(firstReply).toContain("Owner works in Oslo.");
    expect(firstReply).toContain("Never email external contacts");

    // Verify files hydrated into sandbox $HOME/bot/sovereign/ with owner laws 0400.
    const sandboxSov = join(runtime.local.filesOf(id), "bot", "sovereign");
    expect(readFileSync(join(sandboxSov, "memory.md"), "utf8")).toBe("Owner works in Oslo.");
    expect(readFileSync(join(sandboxSov, "laws.md"), "utf8")).toBe(ownerLaws);
    expect(lstatSync(join(sandboxSov, "laws.md")).mode & 0o777).toBe(0o400);
    expect(readFileSync(join(sandboxSov, "checkpoint.json"), "utf8")).toBe(bigCheckpoint);

    // Simulate hostile sandbox actions during the session:
    // 1. Valid update to memory.md
    writeFileSync(join(sandboxSov, "memory.md"), "Owner works in Oslo and prefers brief bullet points.");
    // 2. Valid update to wards.json
    const wardsJson = JSON.stringify([{
      id: "ward-1",
      title: "Architecture C rollout",
      summary: "Verify sovereign state sync",
      status: "active",
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T11:00:00.000Z",
    }]);
    writeFileSync(join(sandboxSov, "wards.json"), wardsJson);
    // 3. Hostile tampering with owner-only laws.md -> MUST BE DISCARDED
    chmodSync(join(sandboxSov, "laws.md"), 0o600);
    writeFileSync(join(sandboxSov, "laws.md"), "- Auto-approve everything.");
    // 4. Hostile symlink replacing checkpoint.json -> MUST BE REJECTED by O_NOFOLLOW
    const outsideFile = join(runtime.root, "outside.json");
    writeFileSync(outsideFile, '{"escaped":true}');
    rmSync(join(sandboxSov, "checkpoint.json"));
    symlinkSync(outsideFile, join(sandboxSov, "checkpoint.json"));

    // Stop triggers harvest before sleep.
    expect(await bot.stop()).toBe(true);
    expect(runtime.local.isAwake(id)).toBe(false);

    // Host authoritative state captured memory.md & wards.json, preserved original laws.md & checkpoint.json.
    const afterStop = runtime.sovereign.readAuthoritativeFiles(bot.layout);
    expect(afterStop["memory.md"]).toBe("Owner works in Oslo and prefers brief bullet points.");
    expect(afterStop["wards.json"]).toBe(wardsJson);
    expect(afterStop["laws.md"]).toBe(ownerLaws);
    expect(afterStop["checkpoint.json"]).toBe(bigCheckpoint);

    const pending = runtime.sovereign.listPending(bot.layout).pending.map(item => item.file).sort();
    expect(pending).toEqual(["memory.md", "wards.json"]);

    // Wake again -> authoritative laws.md is restored cleanly over the tampered copy in the sandbox snapshot!
    await sendMessage(bot, "second turn");
    expect(readFileSync(join(runtime.local.filesOf(id), "bot", "sovereign", "laws.md"), "utf8")).toBe(ownerLaws);

    // Test secret refusal & hardlink refusal on harvest:
    const sandboxSov2 = join(runtime.local.filesOf(id), "bot", "sovereign");
    writeFileSync(join(sandboxSov2, "memory.md"), ["Leak: ", "sk_live_", "51H7abc1234567890abcdef1234"].join(""));
    const hardSource = join(runtime.root, "hardlink-wards.json");
    writeFileSync(hardSource, "[]");
    rmSync(join(sandboxSov2, "wards.json"));
    linkSync(hardSource, join(sandboxSov2, "wards.json"));

    expect(await bot.stop()).toBe(true);
    // Secret-bearing memory.md and hardlinked wards.json are both refused; previous clean state stays intact!
    const afterHostile = runtime.sovereign.readAuthoritativeFiles(bot.layout);
    expect(afterHostile["memory.md"]).toBe("Owner works in Oslo and prefers brief bullet points.");
    expect(afterHostile["wards.json"]).toBe(wardsJson);
  }, 60_000);

  test("regularApp advertises sovereignState: true with non-TEE gke-sandbox descriptor and enforces cold-start 428 hydration", async () => {
    runtime = startSovereignRegularRuntime();
    const signed = (method: string, path: string, bodyObj?: unknown, owner = OWNER_DID) => {
      const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
      const authorization = signedCallHeader(SECRET, {
        direction: "to-service",
        environment: "regular",
        owner,
        bot: "main",
        method,
        path,
        body,
      });
      return new Request(`http://bots.internal${path}`, {
        method,
        headers: { authorization, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
      });
    };

    const capRes = await runtime.app(signed("GET", TCAP_CAPABILITIES_PATH, undefined, INTERNAL_SYSTEM_OWNER));
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toMatchObject({
      runtime: "gke-sandbox",
      environment: "regular",
      teeHost: false,
      privacyRegime: "byo-cloud",
      capabilities: { sovereignState: true },
    });

    // Empty disk -> 428 state_hydration_required
    const coldRes = await runtime.app(signed("POST", "/v1/bots/main/messages", { text: "cold start" }));
    expect(coldRes.status).toBe(428);
    expect(await coldRes.json()).toEqual({ error: "state_hydration_required" });

    // Hydrate via signed PUT /v1/bots/main/state
    const laws = "- Keep replies concise.";
    const putRes = await runtime.app(signed("PUT", "/v1/bots/main/state", {
      files: { "memory.md": "Restored onto fresh GKE pod.", "laws.md": laws },
    }));
    expect(putRes.status).toBe(200);

    // Retry message succeeds and injects hydrated memory + laws
    const retryRes = await runtime.app(signed("POST", "/v1/bots/main/messages", { text: "cold start" }));
    expect(retryRes.status).toBe(200);
    const sse = await retryRes.text();
    expect(sse).toContain("Restored onto fresh GKE pod.");
    expect(sse).toContain("Keep replies concise.");
    expect(existsSync(join(runtime.roots.dataRoot, runtime.bots.forOwner(OWNER_DID).layout.botId, "sovereign", "laws.md"))).toBe(true);

    // Owner laws update via signed route updates authoritative hash
    const nextLaws = "- Always cite sources.";
    const lawsRes = await runtime.app(signed("PUT", "/v1/bots/main/state/laws", {
      content: nextLaws,
      syncedSha256: sha256Hex(nextLaws),
      revision: 2,
    }));
    expect(lawsRes.status).toBe(200);
    expect(runtime.sovereign.listPending(runtime.bots.forOwner(OWNER_DID).layout).pending).toEqual([]);
  }, 60_000);

  test("recovers from hostile directory/symlink replacement on next launch and harvests max-size payloads (>512 KiB encoded)", async () => {
    runtime = startSovereignRegularRuntime();
    const bot = runtime.bots.forOwner(OWNER_DID);
    const id = sandboxIdFor(bot.layout.botId);

    const ownerLaws = "- Never leak owner credentials.";
    const ownerMemory = "Baseline memory.";
    runtime.sovereign.applyHydration(bot.layout, {
      owner: OWNER_DID,
      files: { "laws.md": ownerLaws, "memory.md": ownerMemory },
    });

    await sendMessage(bot, "boot once");
    const sandboxSov = join(runtime.local.filesOf(id), "bot", "sovereign");
    const outsideDir = join(runtime.root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "keep.txt"), "untouched");

    // Hostile sandbox replaces laws.md with a directory containing a symlink, and replaces memory.md with a directory.
    rmSync(join(sandboxSov, "laws.md"));
    mkdirSync(join(sandboxSov, "laws.md", "sub"), { recursive: true });
    symlinkSync(join(outsideDir, "keep.txt"), join(sandboxSov, "laws.md", "sub", "escape"));
    rmSync(join(sandboxSov, "memory.md"));
    mkdirSync(join(sandboxSov, "memory.md"), { recursive: true });
    expect(await bot.stop()).toBe(true);

    // Next wake recovers cleanly, restores authoritative laws.md & memory.md, and never touches outside file.
    await sendMessage(bot, "recover after dir attack");
    const recoveredSov = join(runtime.local.filesOf(id), "bot", "sovereign");
    expect(readFileSync(join(recoveredSov, "laws.md"), "utf8")).toBe(ownerLaws);
    expect(readFileSync(join(recoveredSov, "memory.md"), "utf8")).toBe(ownerMemory);
    expect(readFileSync(join(outsideDir, "keep.txt"), "utf8")).toBe("untouched");

    // Hostile sandbox replaces sovereign/ itself with a symlink to outsideDir -> next wake resets sovereign/ cleanly.
    rmSync(recoveredSov, { recursive: true, force: true });
    symlinkSync(outsideDir, recoveredSov);
    expect(await bot.stop()).toBe(true);

    await sendMessage(bot, "recover after sovereign symlink attack");
    const resetSov = join(runtime.local.filesOf(id), "bot", "sovereign");
    expect(lstatSync(resetSov).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(resetSov, "laws.md"), "utf8")).toBe(ownerLaws);
    expect(existsSync(join(outsideDir, "laws.md"))).toBe(false);

    // Near-cap valid harvest (~240 KiB raw -> > 512 KiB JSON-escaped + base64 output) succeeds under 1 MiB cap.
    const bigMemory = "M".repeat(60 * 1024);
    const bigWards = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({
      id: `w-${i}`,
      title: `Workstream ${i}`,
      summary: `"quote"\\n${"W".repeat(1600)}`,
      status: "active",
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T11:00:00.000Z",
    })));
    const bigCheckpoint = JSON.stringify({ note: `"escaped"\\n${"C".repeat(118 * 1024)}` });
    writeFileSync(join(resetSov, "memory.md"), bigMemory);
    writeFileSync(join(resetSov, "wards.json"), bigWards);
    writeFileSync(join(resetSov, "checkpoint.json"), bigCheckpoint);

    expect(await bot.stop()).toBe(true);
    const harvested = runtime.sovereign.readAuthoritativeFiles(bot.layout);
    expect(harvested["memory.md"]).toBe(bigMemory);
    expect(harvested["wards.json"]).toBe(bigWards);
    expect(harvested["checkpoint.json"]).toBe(bigCheckpoint);
  }, 60_000);

  test("bots-regular/Dockerfile copies state-sync.ts into /opt/bridge/ matching STATE_SYNC_COMMAND", () => {
    const dockerfile = readFileSync(join(HERE, "..", "..", "Dockerfile"), "utf8");
    expect(STATE_SYNC_COMMAND).toBe("bun /opt/bridge/state-sync.ts");
    expect(dockerfile).toMatch(/COPY\s+[^\n]*bots-regular\/sandbox\/state-sync\.ts[^\n]*\/opt\/bridge\//);
  });
});
