import { afterEach, describe, expect, test } from "bun:test";
import { sandboxIdFor } from "../provider";
import { type Runtime, send, startRuntime } from "./harness";

const OWNER = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";

let runtime: Runtime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

describe("a sandbox whose machine is taken away", () => {
  test("the next message wakes the bot from its last snapshot; what came after that snapshot is gone", async () => {
    runtime = startRuntime();
    const { local } = runtime.provider;
    const bot = runtime.bots.forOwner(OWNER);
    const id = sandboxIdFor(bot.layout.botId);
    expect((await send(bot, "one")).text).toBe("pong 1: one");
    expect(await bot.stop()).toBe(true);
    expect((await send(bot, "two")).text).toBe("pong 2: two");

    await local.lose(id);

    expect(await send(bot, "three")).toMatchObject({ text: "pong 2: three", end: expect.stringMatching(/^done /) });
    expect(local.events.filter(event => event.id === id && ["create", "wake"].includes(event.operation)).map(event => event.operation))
      .toEqual(["create", "wake", "wake"]);
  }, 60_000);
});
