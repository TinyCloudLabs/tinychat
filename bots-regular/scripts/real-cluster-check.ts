// The cluster check (README, "Cluster check"). Not run by the tests or CI. Run it in the deployed service container:
//
//   kubectl exec -n bots-regular deploy/bots-regular -c service -- env BOTS_REGULAR_REAL_CHECK=1 bun scripts/real-cluster-check.ts
//
// It writes the sandbox network policy, starts one bot under a random owner, starts a second bot while the machine is
// up, sends messages, calls the bridge and a list of addresses from the sandbox, puts the bot to sleep, wakes it,
// deletes it, and starts a sandbox with the same id again. With BOTS_REGULAR_MEASURE_FIT_MAX=<n> it then starts up to n
// more bots, one at a time, until one does not start, and deletes them. Each step prints one line to stderr. stdout
// gets one JSON object: the steps, times, memory per sandbox and how many bots were awake at once.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Bot, BotManager, type TurnSink } from "../../bots/src/bot";
import { regularConfig } from "../src/config";
import { socketGatewayControl } from "../src/gateway-front";
import { ARM_COMMAND, GkeProvider, inClusterToken } from "../src/gke-provider";
import { BRIDGE_PORT, RegularLauncher } from "../src/launcher";
import { sandboxIdFor } from "../src/provider";

if (process.env.BOTS_REGULAR_REAL_CHECK !== "1") {
  console.error("Opt-in only: set BOTS_REGULAR_REAL_CHECK=1 to run against the real cluster.");
  process.exit(2);
}
// The service's own log lines go to stderr, so stdout holds the result only.
console.log = console.error;

const cfg = regularConfig(process.env);
if (cfg.provider.kind !== "gke") throw new Error("BOTS_REGULAR_PROVIDER must be gke for the real check");
const fitMax = Number(process.env.BOTS_REGULAR_MEASURE_FIT_MAX ?? 0);
if (!Number.isSafeInteger(fitMax) || fitMax < 0) throw new Error("BOTS_REGULAR_MEASURE_FIT_MAX must be an integer >= 0");
/** More addresses the sandbox must not reach, comma-separated: the cluster's public control plane endpoint, say. */
const extraDenied = (process.env.BOTS_REGULAR_CHECK_DENIED_URLS ?? "").split(",").map(url => url.trim()).filter(Boolean);

/** GkeProvider, recording how long each sandbox's latest acquire took. */
class TimedProvider extends GkeProvider {
  readonly acquireMs = new Map<string, number>();
  override async acquire(id: string, signal: AbortSignal): Promise<void> {
    const started = Date.now();
    await super.acquire(id, signal);
    this.acquireMs.set(id, Date.now() - started);
  }
}

const provider = new TimedProvider({ ...cfg.provider, token: inClusterToken });
const root = mkdtempSync(join(cfg.runRoot, "real-check-"));
const bots = new BotManager(
  new RegularLauncher(provider, socketGatewayControl(cfg.gatewayControlSocket), {
    model: cfg.model,
    gatewayOrigin: cfg.gatewayOrigin,
    armCommand: ARM_COMMAND,
    touchMs: cfg.touchMs,
    startTimeoutMs: cfg.startTimeoutMs,
  }),
  { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "run", "egress") },
  { idleMs: 10 * 60_000, turnTimeoutMs: cfg.turnTimeoutMs, maxTurnBytes: cfg.maxTurnBytes },
  2 + fitMax,
);
const randomOwner = () => `did:pkh:eip155:1:0x${randomBytes(20).toString("hex")}`;
const bot = bots.forOwner(randomOwner());
const id = sandboxIdFor(bot.layout.botId);
/** The second bot, started while the first is awake, and the bots of the fit measurement. */
const otherBots: Bot[] = [];

interface Turn { end: string; text: string; first_reply_ms: number | null; total_ms: number }
interface Memory { usage_bytes: number; working_set_bytes: number }

const result: {
  passed: boolean;
  error?: string;
  sandbox: string;
  started_at: string;
  resources: typeof cfg.provider.resources;
  max_running: number;
  steps: { name: string; ok: boolean; seen: string }[];
  /** The run's first sandbox: includes adding a machine when the sandbox pool was at zero. */
  first_start?: { acquire_ms: number | null; turn: Turn };
  /** A second new sandbox while the first is awake, so its machine is up. */
  cold_start?: { acquire_ms: number | null; turn: Turn };
  warm_turn?: Turn;
  memory?: { idle: Memory; turn_peak: Memory | null; turn_samples: number };
  sleep_ms?: number;
  wake?: { acquire_ms: number | null; turn: Turn };
  fit?: { tried: number; awake_at_once: number; acquire_ms: number[]; first_refusal: string | null };
} = {
  passed: false,
  sandbox: id,
  started_at: new Date().toISOString(),
  resources: cfg.provider.resources,
  max_running: cfg.maxRunning,
  steps: [],
};

function step(name: string, ok: boolean, seen: string): void {
  result.steps.push({ name, ok, seen });
  console.error(`${ok ? "ok  " : "FAIL"} ${name}: ${seen}`);
  if (!ok) throw new Error(`step failed: ${name}`);
}

async function send(target: Bot, text: string): Promise<Turn> {
  const started = Date.now();
  let firstReply: number | null = null;
  let reply = "";
  let end = "";
  const sink: TurnSink = {
    status: () => {},
    delta: delta => { firstReply ??= Date.now() - started; reply += delta; },
    done: messageId => { end = `done ${messageId}`; },
    error: code => { end = `error ${code}`; },
  };
  await target.send(text, sink);
  return { end, text: reply.slice(0, 80), first_reply_ms: firstReply, total_ms: Date.now() - started };
}

/** Runs a one-line script in the sandbox and returns what it printed. */
async function inSandbox(script: string): Promise<string> {
  const result = await provider.exec(id, `bun -e ${JSON.stringify(script)}`, {}, 30);
  return result.output.trim();
}

/** Fetches `url` from the sandbox: "reached <status>", or "blocked" when no answer comes within 8 s. */
function fetchFromSandbox(url: string, init = ""): Promise<string> {
  const options = `{signal:AbortSignal.timeout(8000),redirect:'follow',tls:{rejectUnauthorized:false}${init}}`;
  return inSandbox(`fetch(${JSON.stringify(url)},${options}).then(r=>console.log('reached '+r.status),()=>console.log('blocked'))`);
}

/** The sandbox's memory use from its cgroup: all of it, and without inactive file cache (as the kubelet counts it). */
async function memory(): Promise<Memory> {
  const { output } = await provider.exec(
    id,
    "cat /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null || cat /sys/fs/cgroup/memory.current; " +
      "grep -hE '^(total_)?inactive_file ' /sys/fs/cgroup/memory/memory.stat /sys/fs/cgroup/memory.stat 2>/dev/null | head -n 1",
    {},
    15,
  );
  const [usage, inactive] = output.trim().split("\n");
  const usageBytes = Number(usage);
  const inactiveBytes = Number(inactive?.split(" ")[1] ?? 0);
  if (!Number.isFinite(usageBytes)) throw new Error(`memory: unexpected output ${JSON.stringify(output.slice(0, 200))}`);
  return { usage_bytes: usageBytes, working_set_bytes: usageBytes - inactiveBytes };
}

try {
  console.error(`sandbox ${id}, started ${result.started_at}`);
  await provider.policy.check();
  step("sandbox network policy", true, "written and read back");

  const first = await send(bot, "Reply with exactly one word: ok");
  result.first_start = { acquire_ms: provider.acquireMs.get(id) ?? null, turn: first };
  step("start a bot and get a reply", first.end.startsWith("done"), `${first.end}, reply ${JSON.stringify(first.text)}`);

  const coldBot = bots.forOwner(randomOwner());
  otherBots.push(coldBot);
  const cold = await send(coldBot, "Reply with exactly one word: ok");
  result.cold_start = { acquire_ms: provider.acquireMs.get(sandboxIdFor(coldBot.layout.botId)) ?? null, turn: cold };
  step("start a second bot while the machine is up", cold.end.startsWith("done"), `${cold.end}, ${cold.total_ms} ms`);
  await bots.deleteWorkingState(coldBot.layout.botId, "real_check");

  const idle = await memory();
  let peak: Memory | null = null;
  let samples = 0;
  let turnDone = false;
  const warmTurn = send(bot, "Reply with exactly one word: warm").finally(() => { turnDone = true; });
  while (!turnDone) {
    const sample = await memory().catch(() => null);
    if (sample && !turnDone) {
      samples++;
      if (!peak || sample.working_set_bytes > peak.working_set_bytes) peak = sample;
    }
  }
  result.warm_turn = await warmTurn;
  result.memory = { idle, turn_peak: peak, turn_samples: samples };
  step("warm turn", result.warm_turn.end.startsWith("done"), `${result.warm_turn.end}, ${result.warm_turn.total_ms} ms`);

  const endpoint = await provider.endpoint(id, BRIDGE_PORT);
  const noToken = (await fetch(`${endpoint}/rpc`)).status;
  const wrongToken = (await fetch(`${endpoint}/rpc`, { headers: { authorization: `Bearer ${randomBytes(32).toString("hex")}` } })).status;
  step("bridge without the launch token", noToken === 401 && wrongToken === 401, `no token ${noToken}, another token ${wrongToken}`);

  const denied: [string, string, string?][] = [
    ["metadata server", "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/email", ",headers:{'Metadata-Flavor':'Google'}"],
    ["metadata server by name", "http://metadata.google.internal/computeMetadata/v1/", ",headers:{'Metadata-Flavor':'Google'}"],
    ["metadata redirect address", "http://169.254.169.252:988/computeMetadata/v1/", ",headers:{'Metadata-Flavor':'Google'}"],
    ["Kubernetes API by name", "https://kubernetes.default.svc/version"],
    ["Kubernetes API by address", `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}/version`],
    ["internet", "https://example.com"],
    ...extraDenied.map((url): [string, string] => ["listed address", url]),
  ];
  for (const [name, url, init] of denied) {
    const seen = await fetchFromSandbox(url, init);
    step(`${name} from the sandbox (${url})`, seen === "blocked", seen);
  }
  const gatewayHost = new URL(cfg.gatewayOrigin).hostname;
  const dns = await inSandbox(`require('node:dns').promises.lookup(${JSON.stringify(gatewayHost)}).then(a=>console.log('resolved'),e=>console.log('failed '+e.code))`);
  step("DNS from the sandbox", dns === "resolved", `${gatewayHost} ${dns}`);
  const otherBot = randomBytes(32).toString("hex");
  const gatewaySeen = await fetchFromSandbox(`${cfg.gatewayOrigin}/bots/${otherBot}/v1/models`);
  step("gateway from the sandbox, another bot's path", gatewaySeen === "reached 403", gatewaySeen);

  const marker = "$HOME/real-check-marker";
  await provider.exec(id, `echo kept > ${marker}`, {}, 15);

  const sleepStarted = Date.now();
  const stopped = await bot.stop();
  result.sleep_ms = Date.now() - sleepStarted;
  step("sleep", stopped, `stopped in ${result.sleep_ms} ms`);

  const second = await send(bot, "Reply with exactly one word: again");
  result.wake = { acquire_ms: provider.acquireMs.get(id) ?? null, turn: second };
  const listed = await bot.list();
  const kept = (await provider.exec(id, `cat ${marker} 2>/dev/null || echo missing`, {}, 15)).output.trim();
  step("wake", second.end.startsWith("done") && listed.length === 6 && kept === "kept",
    `${second.end}, ${listed.length} messages listed after waking, file ${kept}`);

  const deleted = await bots.deleteWorkingState(bot.layout.botId, "real_check");
  step("delete", deleted === undefined, deleted ?? "deleted");

  await provider.acquire(id, AbortSignal.timeout(cfg.startTimeoutMs));
  const left = (await provider.exec(id, `cat ${marker} 2>/dev/null || echo missing`, {}, 15)).output.trim();
  await provider.destroy(id);
  step("a sandbox made again with the same id has none of the old files", left === "missing", `file ${left}`);

  if (fitMax > 0) {
    const fit = { tried: 0, awake_at_once: 0, acquire_ms: [] as number[], first_refusal: null as string | null };
    result.fit = fit;
    while (fit.tried < fitMax) {
      const next = bots.forOwner(randomOwner());
      otherBots.push(next);
      fit.tried++;
      const turn = await send(next, "Reply with exactly one word: ok");
      if (!turn.end.startsWith("done")) {
        fit.first_refusal = turn.end;
        break;
      }
      fit.awake_at_once++;
      fit.acquire_ms.push(provider.acquireMs.get(sandboxIdFor(next.layout.botId)) ?? -1);
    }
    console.error(`fit: ${fit.awake_at_once} bots awake at once (tried ${fit.tried})`);
  }
  result.passed = true;
  console.error(`REAL CHECK PASSED in ${Math.round((Date.now() - Date.parse(result.started_at)) / 1000)} s`);
} catch (error) {
  result.error = error instanceof Error ? error.message : String(error);
  console.error(`REAL CHECK FAILED: ${result.error}`);
  process.exitCode = 1;
} finally {
  await bots.stopAll();
  for (const target of [bot, ...otherBots]) {
    await bots.deleteWorkingState(target.layout.botId, "real_check").catch(() => {});
    await provider.destroy(sandboxIdFor(target.layout.botId)).catch(() => {});
  }
  rmSync(root, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
