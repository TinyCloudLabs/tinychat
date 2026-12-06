import { describe, expect, test } from "bun:test";
import { createApp } from "../../../bots/src/server";
import { botsFromEnv, eraseMainBotData, type BotsConfig } from "../routes/bots.js";

const ADDRESS = "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa";
const SECRET = "bots-contract-secret-not-real";

type EraseOwner = (owner: string, keys: readonly string[]) => Promise<string | undefined>;

/** The backend's erase call against the bots service's own request handler, in process: no network. */
function pair(eraseOwner: EraseOwner | undefined) {
  const erased: string[] = [];
  const handle = createApp({
    secret: SECRET,
    // The address is off the account list: the erase is answered all the same.
    accounts: new Set(),
    acceptLegacyOwnerHeader: false,
    bots: {
      forOwner: () => { throw new Error("not used by the erase"); },
      ...(eraseOwner ? { eraseOwner: async (owner: string, keys: readonly string[]) => { erased.push(owner); return eraseOwner(owner, keys); } } : {}),
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(String(input), init))) as typeof fetch;
  const config: BotsConfig = { ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: SECRET, BOTS_TEST_ACCOUNTS: "*" })!, fetchImpl };
  return { config, erased };
}

describe("the backend's erase call against the bots service's erase route", () => {
  test("an erase the service completes is gone, for the owner the call is signed for", async () => {
    const { config, erased } = pair(async () => undefined);
    expect(await eraseMainBotData(config, ADDRESS)).toBe("gone");
    expect(erased).toHaveLength(1);
  });

  test("every cause the service says to ask again for is pending, and any other cause is failed", async () => {
    for (const cause of ["closing", "in_use", "gateway_cleanup_pending", "teardown_failed", "gateway_erase_failed"]) {
      expect(await eraseMainBotData(pair(async () => cause).config, ADDRESS)).toBe("pending");
    }
    for (const cause of ["residue", "error", "anything_else"]) {
      expect(await eraseMainBotData(pair(async () => cause).config, ADDRESS)).toBe("failed");
    }
  });

  test("a service that fails inside the erase answers failed, not gone", async () => {
    expect(await eraseMainBotData(pair(async () => { throw new Error("boom"); }).config, ADDRESS)).toBe("failed");
  });

  test("a service without an erase answers 404, which is not gone", async () => {
    expect(await eraseMainBotData(pair(undefined).config, ADDRESS)).toBe("failed");
  });
});
