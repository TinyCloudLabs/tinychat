import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OwnerManifests } from "../../../bots/src/manifest";
import { signedCallHeader } from "../../../bots/src/signed-call";
import { regularApp } from "../app";
import { sandboxIdFor } from "../provider";
import { type Runtime, startRuntime } from "./harness";

const SECRET = "r".repeat(64);
const A = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
const B = "did:pkh:eip155:1:0x00000000000000000000000000000000000000bb";
const KEY_A = "a1".repeat(16);
const KEY_B = "b2".repeat(16);

let runtime: Runtime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

describe("the service opens only the calling owner's sandboxes", () => {
  test("owner A's calls reach A's sandboxes only, whatever bot, path or header they name", async () => {
    runtime = startRuntime();
    const { local } = runtime.provider;
    const manifest = new OwnerManifests(join(runtime.root, "owners"));
    manifest.announce(A, KEY_A, "active", 1);
    manifest.announce(B, KEY_B, "active", 1);
    const app = regularApp({ secret: SECRET, accounts: "*", bots: runtime.bots, manifest });

    const call = (owner: string, key: string, method: "GET" | "POST", text?: string, path = `/v1/bots/${key}/messages`) => {
      const body = text === undefined ? undefined : JSON.stringify({ text });
      const authorization = signedCallHeader(SECRET, { direction: "to-service", environment: "regular", owner, bot: key, method, path, body });
      return app(new Request(`http://bots.internal${path}`, { method, body, headers: { authorization, "x-tinycloud-owner": B } }));
    };
    // Awake sandboxes are touched in the background; every other call opens or uses a sandbox.
    const idsTouched = async (run: () => Promise<Response>) => {
      const before = local.events.length;
      const response = await run();
      const text = await response.text();
      const opened = local.events.slice(before).filter(event => event.operation !== "touch");
      return { status: response.status, text, ids: new Set(opened.map(event => event.id)) };
    };
    const idOf = (owner: string, key: string) =>
      sandboxIdFor((key === "main" ? runtime!.bots.forOwner(owner) : runtime!.bots.forBot(owner, key)).layout.botId);
    const aIds = new Set([idOf(A, "main"), idOf(A, KEY_A)]);
    const bIds = new Set([idOf(B, "main"), idOf(B, KEY_B)]);

    for (const key of ["main", KEY_B]) {
      const b = await idsTouched(() => call(B, key, "POST", `b's words for ${key}`));
      expect(b.text).toContain(`pong 1: b's words for ${key}`);
      expect([...b.ids].every(id => bIds.has(id))).toBe(true);
    }

    for (const key of ["main", KEY_A]) {
      const sent = await idsTouched(() => call(A, key, "POST", "a's words"));
      expect(sent.text).toContain("pong 1: a's words");
      expect(sent.ids.size).toBeGreaterThan(0);
      expect([...sent.ids].every(id => aIds.has(id))).toBe(true);
      const listed = await idsTouched(() => call(A, key, "GET"));
      expect(listed.status).toBe(200);
      expect(listed.text).toContain("a's words");
      expect(listed.text).not.toContain("b's words");
      expect([...listed.ids].every(id => aIds.has(id))).toBe(true);
    }

    // B's bot named by A, or A's signature moved onto B's bot: nothing of B's is opened.
    const refused = [
      await idsTouched(() => call(A, KEY_B, "GET")),
      await idsTouched(() => call(A, KEY_B, "POST", "into b's bot")),
      await idsTouched(() => call(A, KEY_A, "GET", undefined, `/v1/bots/${KEY_B}/messages`)),
    ];
    expect(refused.map(result => result.status)).toEqual([404, 404, 401]);
    for (const result of refused) expect(result.ids.size).toBe(0);
    expect(local.events.filter(event => event.operation === "exec" || event.operation === "endpoint").every(event =>
      aIds.has(event.id) || bIds.has(event.id))).toBe(true);
  }, 120_000);
});
