import { describe, expect, jest, test } from "bun:test";
import { Bot, type ErrorCode, RunningLimit, type Sandbox, type SandboxLauncher, type TurnSink } from "../bot";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botIdFor } from "../owner";
import { botLayout } from "../layout";
import type { Frame } from "../rpc";

/** Stands in for OMP behind the RPC channel: records commands and lets the test emit frames. */
class FakeSandbox implements Sandbox {
  readonly commands: Record<string, unknown>[] = [];
  readonly #listeners = new Set<(frame: Frame) => void>();
  readonly #exit = Promise.withResolvers<void>();
  readonly exited = this.#exit.promise;
  readonly prompted = Promise.withResolvers<string>();
  #seq = 0;

  nextId(): string {
    return `p-${++this.#seq}`;
  }
  async request(command: Record<string, unknown>): Promise<unknown> {
    this.commands.push(command);
    if (command.type === "prompt") this.prompted.resolve(command.id as string);
    return { agentInvoked: true };
  }
  onFrame(listener: (frame: Frame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  emit(frame: Frame): void {
    for (const listener of this.#listeners) listener(frame);
  }
  async refreshEgress(): Promise<void> {}
  snapshots = 0;
  async snapshot(): Promise<void> {
    this.snapshots++;
  }
  async stop(): Promise<void> {
    this.#exit.resolve();
  }
}

function recorder() {
  const events: Array<[string, unknown]> = [];
  const sink: TurnSink = {
    status: state => events.push(["status", state]),
    delta: text => events.push(["delta", text]),
    done: messageId => events.push(["done", messageId]),
    error: (code: ErrorCode) => events.push(["error", code]),
  };
  return { events, sink };
}
const OPTIONS = { idleMs: 60_000, turnTimeoutMs: 300_000, maxTurnBytes: 16 };

function setup() {
  const sandbox = new FakeSandbox();
  const launcher: SandboxLauncher = { hasState: () => true, leftover: () => false, launch: async () => sandbox };
  const bot = new Bot(botLayout("c".repeat(64), { dataRoot: "/d", runRoot: "/r", egressRoot: "/e" }), launcher, OPTIONS, new RunningLimit(1));
  return { bot, sandbox };
}

const delta = (text: string, role = "assistant"): Frame => ({
  type: "message_update",
  message: { role },
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
});

describe("one message at a time", () => {
  test("a second send while one runs gets busy; the first still completes", async () => {
    const { bot, sandbox } = setup();
    const first = recorder();
    const second = recorder();
    const running = bot.send("one", first.sink);
    const id = await sandbox.prompted.promise;
    await bot.send("two", second.sink);
    expect(second.events).toEqual([["error", "busy"]]);
    sandbox.emit({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: true });
    await running;
    expect(first.events.at(-1)?.[0]).toBe("done");
    expect(sandbox.commands.filter(command => command.type === "prompt")).toHaveLength(1);
  });
});

describe("turn events", () => {
  test("assistant text deltas stream, the done id matches the listed reply, other frames are ignored", async () => {
    const { bot, sandbox } = setup();
    const { events, sink } = recorder();
    const running = bot.send("hi", sink);
    const id = await sandbox.prompted.promise;
    sandbox.emit(delta("po"));
    sandbox.emit({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } });
    sandbox.emit(delta("ignored", "user"));
    sandbox.emit({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: 42 } });
    sandbox.emit(delta("ng"));
    sandbox.emit({ type: "message_end", message: { role: "assistant", timestamp: 1_700_000_000_123 } });
    sandbox.emit(delta("again"));
    sandbox.emit({ type: "prompt_result", id: "someone-else", status: "error" });
    sandbox.emit({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: true });
    await running;
    expect(events).toEqual([
      ["status", "starting"],
      ["status", "working"],
      ["delta", "po"],
      ["delta", "ng"],
      ["delta", "\n\n"],
      ["delta", "again"],
      ["done", "b-1700000000123"],
    ]);
  });

  for (const [status, code] of [
    ["error", "model_unavailable"],
    ["aborted", "bot_unavailable"],
  ] as const) {
    test(`prompt_result ${status} ends with ${code}`, async () => {
      const { bot, sandbox } = setup();
      const { events, sink } = recorder();
      const running = bot.send("hi", sink);
      const id = await sandbox.prompted.promise;
      sandbox.emit({ type: "prompt_result", id, status, error: { message: "raw upstream error text" } });
      await running;
      expect(events.at(-1)).toEqual(["error", code]);
    });
  }

  test("a sandbox that dies mid-turn ends the turn with bot_unavailable", async () => {
    const { bot, sandbox } = setup();
    const { events, sink } = recorder();
    const running = bot.send("hi", sink);
    await sandbox.prompted.promise;
    await sandbox.stop();
    await running;
    expect(events.at(-1)).toEqual(["error", "bot_unavailable"]);
  });

  test("a reply past the per-turn byte cap aborts the agent's turn and ends with an error", async () => {
    const { bot, sandbox } = setup();
    const { events, sink } = recorder();
    const running = bot.send("hi", sink);
    await sandbox.prompted.promise;
    sandbox.emit(delta("0123456789"));
    sandbox.emit(delta("0123456789"));
    sandbox.emit(delta("never sent"));
    await running;
    expect(events.slice(2)).toEqual([
      ["delta", "0123456789"],
      ["error", "bot_unavailable"],
    ]);
    expect(sandbox.commands.at(-1)).toEqual({ type: "abort" });
  });

  test("a turn with no prompt_result by the deadline ends with an error and its sandbox is stopped", async () => {
    jest.useFakeTimers();
    try {
      const { bot, sandbox } = setup();
      const { events, sink } = recorder();
      const running = bot.send("hi", sink);
      await sandbox.prompted.promise;
      jest.advanceTimersByTime(OPTIONS.turnTimeoutMs + 1);
      await running;
      await sandbox.exited;
      expect(events.at(-1)).toEqual(["error", "turn_timeout"]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("history", () => {
  test("lists user messages and merged replies, newest last, ids matching the streamed done id", async () => {
    const { bot, sandbox } = setup();
    sandbox.request = async command => {
      if (command.type !== "get_messages_page") return undefined;
      return {
        totalMessages: 5,
        messages: [
          { role: "user", content: "hi", timestamp: 1_700_000_000_000 },
          { role: "assistant", content: [{ type: "text", text: "po" }, { type: "toolCall", id: "t" }], timestamp: 1_700_000_000_123 },
          { role: "toolResult", content: [{ type: "text", text: "tool output" }], timestamp: 1_700_000_000_200 },
          { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "again" }], timestamp: 1_700_000_000_300 },
          { role: "user", content: [{ type: "text", text: "notice" }], synthetic: true, timestamp: 1_700_000_000_400 },
        ],
      };
    };
    expect(await bot.list()).toEqual([
      { id: "u-1700000000000", role: "user", text: "hi", at: "2023-11-14T22:13:20.000Z" },
      { id: "b-1700000000123", role: "bot", text: "po\n\nagain", at: "2023-11-14T22:13:20.123Z" },
    ]);
  });

  test("a bot that never ran lists nothing and starts no sandbox", async () => {
    let launched = false;
    const launcher: SandboxLauncher = {
      hasState: () => false,
      leftover: () => false,
      launch: async () => {
        launched = true;
        return new FakeSandbox();
      },
    };
    const bot = new Bot(botLayout("d".repeat(64), { dataRoot: "/d", runRoot: "/r", egressRoot: "/e" }), launcher, OPTIONS, new RunningLimit(1));
    expect(await bot.list()).toEqual([]);
    expect(launched).toBe(false);
  });
});

describe("saved state", () => {
  test("a settled session saves a snapshot", async () => {
    const { bot, sandbox } = setup();
    const running = bot.send("hi", recorder().sink);
    const id = await sandbox.prompted.promise;
    sandbox.emit({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: true });
    await running;
    expect(sandbox.snapshots).toBe(0);
    sandbox.emit({ type: "session_settled" });
    expect(sandbox.snapshots).toBe(1);
  });
});

describe("running cap", () => {
  test("a start past BOTS_MAX_RUNNING gets bot_unavailable and launches nothing; the place frees when a sandbox exits", async () => {
    const running = new RunningLimit(1);
    const sandboxes = [new FakeSandbox(), new FakeSandbox()];
    let launches = 0;
    const launcher: SandboxLauncher = { hasState: () => true, leftover: () => false, launch: async () => sandboxes[launches++]! };
    const roots = { dataRoot: "/d", runRoot: "/r", egressRoot: "/e" };
    const first = new Bot(botLayout("e".repeat(64), roots), launcher, OPTIONS, running);
    const second = new Bot(botLayout("f".repeat(64), roots), launcher, OPTIONS, running);

    const firstTurn = first.send("hi", recorder().sink);
    const firstId = await sandboxes[0]!.prompted.promise;
    const refused = recorder();
    await second.send("hi", refused.sink);
    expect(refused.events).toEqual([
      ["status", "starting"],
      ["error", "at_capacity"],
    ]);
    expect(launches).toBe(1);

    sandboxes[0]!.emit({ type: "prompt_result", id: firstId, status: "completed", agentInvoked: true, sessionSettled: true });
    await firstTurn;
    await first.stop();
    const secondTurn = second.send("hi", recorder().sink);
    const secondId = await sandboxes[1]!.prompted.promise;
    expect(launches).toBe(2);
    sandboxes[1]!.emit({ type: "prompt_result", id: secondId, status: "completed", agentInvoked: true, sessionSettled: true });
    await secondTurn;
  });

  test("an unconfirmed leftover keeps its place: with the cap at N, a leftover and N-1 running bots refuse the next start", async () => {
    const max = 3;
    const running = new RunningLimit(max);
    const leftovers = new Set<string>();
    const sandboxes = Array.from({ length: max + 1 }, () => new FakeSandbox());
    let launches = 0;
    const launcher: SandboxLauncher = {
      hasState: () => true,
      leftover: layout => leftovers.has(layout.botId),
      launch: async () => sandboxes[launches++]!,
    };
    const roots = { dataRoot: "/d", runRoot: "/r", egressRoot: "/e" };
    const bots = ["1", "2", "3", "4"].map(c => new Bot(botLayout(c.repeat(64), roots), launcher, OPTIONS, running));
    const converse = async (bot: Bot, sandbox: FakeSandbox) => {
      const turn = bot.send("hi", recorder().sink);
      sandbox.emit({ type: "prompt_result", id: await sandbox.prompted.promise, status: "completed", agentInvoked: true, sessionSettled: true });
      await turn;
    };

    // Bot 1 runs, then its teardown ends unconfirmed: a leftover that may still run.
    await converse(bots[0]!, sandboxes[0]!);
    leftovers.add(bots[0]!.layout.botId);
    await bots[0]!.stop();
    // N-1 more bots run.
    await converse(bots[1]!, sandboxes[1]!);
    await converse(bots[2]!, sandboxes[2]!);
    const refused = recorder();
    await bots[3]!.send("hi", refused.sink);
    expect(refused.events).toEqual([
      ["status", "starting"],
      ["error", "at_capacity"],
    ]);
    expect(launches).toBe(3);

    // Bot 1's next start ends the leftover (the launcher confirms it) and reuses its place, so the cap still holds.
    leftovers.delete(bots[0]!.layout.botId);
    await converse(bots[0]!, sandboxes[3]!);
    expect(launches).toBe(4);
    const stillRefused = recorder();
    await bots[3]!.send("hi", stillRefused.sink);
    expect(stillRefused.events.at(-1)).toEqual(["error", "at_capacity"]);
    expect(launches).toBe(4);
  });
});

describe("tool discovery after owner changes access", () => {
  const owner = "did:pkh:eip155:1:0x" + "1".repeat(40);
  async function withBot(
    run: (bot: Bot, first: FakeSandbox, second: FakeSandbox) => Promise<void>,
    beforeLaunch?: () => Promise<void>,
  ) {
    const root = mkdtempSync(join(tmpdir(), "one-tool-refresh-"));
    const first = new FakeSandbox();
    const second = new FakeSandbox();
    const launches = [first, second];
    const layout = botLayout(botIdFor(owner), { dataRoot: root, runRoot: root, egressRoot: root });
    const bot = new Bot(layout, {
      hasState: () => true, leftover: () => false,
      launch: async () => { await beforeLaunch?.(); return launches.shift()!; },
    }, OPTIONS, new RunningLimit(1));
    try {
      await run(bot, first, second);
    } finally {
      await bot.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("grant and revoke Telegram refresh the next tool list without interrupting an active turn or compaction", () =>
    withBot(async (bot, first, second) => {
      const { events, sink } = recorder();
      const running = bot.send("first", sink);
      const id = await first.prompted.promise;
      await bot.setReads(owner, ["telegram"]);
      expect(bot.telemetryState().awake).toBe(true);
      first.emit({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: false });
      await running;
      expect(events.at(-1)?.[0]).toBe("done");
      expect(bot.telemetryState().awake).toBe(true);

      const next = bot.send("second", sink);
      expect(events.at(-1)).toEqual(["status", "starting"]);
      expect(bot.telemetryState()).toMatchObject({ awake: true, busy: true });
      first.emit({ type: "session_settled" });
      await first.exited;
      expect(first.commands.filter(c => c.type === "prompt")).toHaveLength(1);
      second.emit({ type: "prompt_result", id: await second.prompted.promise, status: "completed", agentInvoked: true, sessionSettled: true });
      await next;
      expect(events.at(-1)?.[0]).toBe("done");
      await bot.setReads(owner, ["telegram"]);
      await bot.setReads(owner, ["meetings", "files", "feed_chats", "telegram"]);
      expect(bot.telemetryState().awake).toBe(true);
      await bot.setReads(owner, ["meetings"]);
      await second.exited;
      expect(bot.telemetryState().awake).toBe(false);
    }));

  test("question tools refresh after a history request, with no restart on a repeated setting", () =>
    withBot(async (bot, first, second) => {
      const listing = Promise.withResolvers<void>();
      const page = Promise.withResolvers<{ messages: unknown[] }>();
      first.request = async command => {
        first.commands.push(command);
        listing.resolve();
        return page.promise;
      };
      const history = bot.list();
      await listing.promise;
      await bot.setAsksEnabled(false);
      expect(bot.telemetryState().awake).toBe(true);
      const { events, sink } = recorder();
      const next = bot.send("while loading history", sink);
      expect(events).toEqual([["status", "starting"]]);
      expect(bot.telemetryState()).toMatchObject({ awake: true, busy: true, listing: 1 });
      page.resolve({ messages: [] });
      expect(await history).toEqual([]);
      await first.exited;
      expect(first.commands.map(c => c.type)).toEqual(["get_messages_page"]);
      second.emit({ type: "prompt_result", id: await second.prompted.promise, status: "completed", sessionSettled: true });
      await next;
      expect(events.at(-1)?.[0]).toBe("done");

      await bot.setAsksEnabled(false);
      expect(bot.telemetryState().awake).toBe(true);
      await bot.setAsksEnabled(true);
      await second.exited;
    }));

  test("a change during history startup retires that sandbox before the waiting prompt", async () => {
    const launching = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    await withBot(async (bot, first, second) => {
      first.request = async command => {
        first.commands.push(command);
        return { messages: [] };
      };
      const history = bot.list();
      await launching.promise;
      await bot.setReads(owner, ["telegram"]);
      const { events, sink } = recorder();
      const next = bot.send("during startup", sink);
      resume.resolve();
      expect(await history).toEqual([]);
      await first.exited;
      expect(first.commands.map(c => c.type)).toEqual(["get_messages_page"]);
      second.emit({ type: "prompt_result", id: await second.prompted.promise, status: "completed", sessionSettled: true });
      await next;
      expect(events.at(-1)?.[0]).toBe("done");
      expect(bot.telemetryState()).toMatchObject({ busy: false, awake: true, waking: false });
    }, () => { launching.resolve(); return resume.promise; });
  });

  test("a refresh timeout releases the waiting turn and leaves compaction to finish safely", () =>
    withBot(async (bot, first, second) => {
      const running = bot.send("first", recorder().sink);
      first.emit({ type: "prompt_result", id: await first.prompted.promise, status: "completed", sessionSettled: false });
      await running;
      await bot.setReads(owner, ["telegram"]);
      jest.useFakeTimers();
      try {
        const { events, sink } = recorder();
        const waiting = bot.send("waiting", sink);
        const another = recorder();
        await bot.send("another", another.sink);
        expect(another.events).toEqual([["error", "busy"]]);
        jest.advanceTimersByTime(OPTIONS.turnTimeoutMs + 1);
        await waiting;
        expect(events.at(-1)).toEqual(["error", "bot_unavailable"]);
        expect(bot.telemetryState()).toMatchObject({ awake: true, busy: false });
      } finally {
        jest.useRealTimers();
      }
      first.emit({ type: "session_settled" });
      await first.exited;
      const { events, sink } = recorder();
      const retry = bot.send("retry", sink);
      second.emit({ type: "prompt_result", id: await second.prompted.promise, status: "completed", sessionSettled: true });
      await retry;
      expect(events.at(-1)?.[0]).toBe("done");
    }));
});
