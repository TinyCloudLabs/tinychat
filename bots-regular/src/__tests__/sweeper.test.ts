import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalProvider } from "../local-provider";
import { sandboxIdFor } from "../provider";
import { sweepSandboxes } from "../sweeper";
import { FAKE_AGENT, type Runtime, send, startRuntime } from "./harness";

const OWNER_A = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
const OWNER_B = "did:pkh:eip155:1:0x00000000000000000000000000000000000000bb";
const SIBLING_KEY = "0123456789abcdef0123456789abcdef";
const HOUR_MS = 60 * 60_000;

let runtime: Runtime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

/** Every file under a directory, as text. */
function allText(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

describe("sandbox TTL sweep", () => {
  test("deletes a sandbox asleep past the TTL and spares awake and recently used ones", async () => {
    runtime = startRuntime();
    const { local } = runtime.provider;
    const live = runtime.bots.forOwner(OWNER_A);
    const recent = runtime.bots.forBot(OWNER_A, SIBLING_KEY);
    const abandoned = runtime.bots.forOwner(OWNER_B);
    const [liveId, recentId, abandonedId] = [live, recent, abandoned].map(bot => sandboxIdFor(bot.layout.botId));
    for (const bot of [live, recent, abandoned]) expect((await send(bot, "first")).text).toBe("pong 1: first");
    expect(await recent.stop()).toBe(true);
    expect(await abandoned.stop()).toBe(true);

    const old = (Date.now() - 2 * HOUR_MS) / 1000;
    utimesSync(local.snapshotOf(abandonedId), old, old);
    // An awake sandbox counts from its last touch, not from its files.
    utimesSync(local.filesOf(liveId), old, old);

    expect(await sweepSandboxes(runtime.provider, HOUR_MS)).toEqual([abandonedId]);
    expect(existsSync(local.snapshotOf(abandonedId))).toBe(false);
    expect(local.isAwake(liveId)).toBe(true);
    expect(existsSync(local.snapshotOf(recentId))).toBe(true);
    expect((await send(live, "second")).text).toBe("pong 2: second");
    expect((await send(recent, "second")).text).toBe("pong 2: second");
  }, 60_000);

  test("deletes an awake sandbox nobody touched for the TTL; made again, it has none of its files", async () => {
    const root = mkdtempSync(join(tmpdir(), "bots-regular-sweep-"));
    const provider = new LocalProvider(root, FAKE_AGENT);
    try {
      const id = sandboxIdFor("ab".repeat(32));
      await provider.acquire(id);
      writeFileSync(join(provider.filesOf(id), "left-behind"), "old work");

      expect(await sweepSandboxes(provider, HOUR_MS, Date.now() + 2 * HOUR_MS)).toEqual([id]);
      expect(provider.isAwake(id)).toBe(false);
      expect(await provider.list()).toEqual([]);

      await provider.acquire(id);
      expect(existsSync(join(provider.filesOf(id), "left-behind"))).toBe(false);
      expect(provider.events.filter(event => event.operation === "create" || event.operation === "wake").map(event => event.operation))
        .toEqual(["create", "create"]);
    } finally {
      await provider.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("no sandbox is passed on", () => {
  test("a bot made again after its deletion, and another owner's bot, start with none of the old files", async () => {
    runtime = startRuntime();
    const { local } = runtime.provider;
    const first = runtime.bots.forOwner(OWNER_A);
    const id = sandboxIdFor(first.layout.botId);
    expect((await send(first, "remember the first owner")).text).toBe("pong 1: remember the first owner");
    expect(await first.stop()).toBe(true);
    expect(allText(local.snapshotOf(id))).toContain("remember the first owner");
    expect(await runtime.bots.deleteWorkingState(first.layout.botId, "test")).toBeUndefined();

    const other = runtime.bots.forOwner(OWNER_B);
    const otherId = sandboxIdFor(other.layout.botId);
    expect((await send(other, "hello")).text).toBe("pong 1: hello");
    expect(allText(local.filesOf(otherId))).not.toContain("remember the first owner");

    expect((await send(runtime.bots.forOwner(OWNER_A), "hello again")).text).toBe("pong 1: hello again");
    expect(allText(local.filesOf(id))).not.toContain("remember the first owner");
    expect(local.events.filter(event => event.id === id && (event.operation === "create" || event.operation === "wake"))
      .map(event => event.operation)).toEqual(["create", "create"]);
  }, 60_000);
});
