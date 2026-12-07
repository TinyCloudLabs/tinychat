// An owner who declines OpenKey's sign screen for an import permission's revoke is not asked a second time for it:
// `revokeImportGrants` retries each failed revoke once, and the teardown answers that retry for a declined cid without
// opening OpenKey. Any other failure keeps its retry. Real web SDK on a restored session; the node, the backend and
// OpenKey's connect are stubbed. Fixture: test-fixtures/restoredSession.fixture.ts.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { SessionStore } from "@tinyboilerplate/client";

// bun's mock.module is process-wide, so the real module is put back when this file is done.
const actualClient = await import("@tinyboilerplate/client");
afterAll(() => { mock.module("@tinyboilerplate/client", () => actualClient); });
type Connect = (options?: unknown) => Promise<unknown>;
let connectsTo: Connect | undefined;
mock.module("@tinyboilerplate/client", () => ({
  ...actualClient,
  connectWallet: (options?: unknown) => (connectsTo ? connectsTo(options) : Promise.reject(new Error("no OpenKey window in a test"))),
}));

import { ACCOUNT, ADDRESS, CID_A, CID_B, nodeRevokes, restoredSession, useRestoredWorld, world } from "../../../test-fixtures/restoredSession.fixture";
import { revokeImportGrants } from "./connectorLifecycle";
import { createFirefliesImportGrantsTeardown } from "./firefliesImportGrantsApi";

useRestoredWorld();

const store = { getToken: () => "token", isExpired: () => false, getAddress: () => ADDRESS } as unknown as SessionStore;
type Answer = "sign" | "decline" | "wallet-reject" | "fail";

/** OpenKey whose approval screen answers each request for `cid` as `answer(cid, n)` says (n counts that cid's requests from 1). */
function openKey(answer: (cid: string, n: number) => Answer, connectAnswer: () => "ok" | "decline" = () => "ok") {
  const seen = { connects: 0, requests: [] as string[] };
  const counts = new Map<string, number>();
  connectsTo = async () => {
    seen.connects++;
    if (connectAnswer() === "decline") throw { code: "USER_CANCELLED", message: "closed" };
    return {
      address: ADDRESS,
      openkey: {
        signMessage: async ({ message }: { message: string }) => {
          const cid = /ucan:(\S+)/.exec(message)![1]!;
          seen.requests.push(cid);
          const n = (counts.get(cid) ?? 0) + 1;
          counts.set(cid, n);
          const outcome = answer(cid, n);
          if (outcome === "decline") throw { code: "USER_CANCELLED", message: "closed" };
          if (outcome === "wallet-reject") throw Object.assign(new Error("rejected"), { code: 4001 });
          if (outcome === "fail") throw new Error("network down");
          return { signature: await ACCOUNT.signMessage({ message }) };
        },
      },
    };
  };
  return seen;
}
const asked = (seen: { requests: string[] }, cid: string) => seen.requests.filter(request => request === cid).length;

beforeEach(() => { connectsTo = undefined; });

describe("a declined OpenKey sign screen on a restored session", () => {
  test("is asked once across both attempts, and the permission is reported unconfirmed", async () => {
    const tcw = await restoredSession();
    const seen = openKey(() => "decline");
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(true);
    expect(asked(seen, CID_A)).toBe(1);
    expect(seen.connects).toBe(1);
    expect(nodeRevokes()).toBe(0);
  });

  test("a rejection inside the wallet (4001) is a decline too", async () => {
    const tcw = await restoredSession();
    const seen = openKey(() => "wallet-reject");
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(true);
    expect(asked(seen, CID_A)).toBe(1);
  });

  test("a closed connect screen is a decline: OpenKey is opened once across both attempts", async () => {
    const tcw = await restoredSession();
    const seen = openKey(() => "sign", () => "decline");
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(true);
    expect(seen.connects).toBe(1);
    expect(seen.requests).toEqual([]);
  });

  test("on one cid does not stop the prompt for the next: the other is asked and revoked", async () => {
    const tcw = await restoredSession();
    const seen = openKey(cid => (cid === CID_A ? "decline" : "sign"));
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A, CID_B])).toBe(true);
    expect(asked(seen, CID_A)).toBe(1);
    expect(asked(seen, CID_B)).toBe(1);
    expect(world.revoked.has(CID_B)).toBe(true);
    expect(world.revoked.has(CID_A)).toBe(false);
  });

  test("is not remembered into the next run: a new run asks for the cid, and the owner can approve it", async () => {
    const tcw = await restoredSession();
    const seen = openKey((_cid, n) => (n === 1 ? "decline" : "sign"));
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(true);
    expect(asked(seen, CID_A)).toBe(1);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(false);
    expect(asked(seen, CID_A)).toBe(2);
    expect(world.revoked.has(CID_A)).toBe(true);
  });
});

describe("other failures keep their one retry", () => {
  test("a node refusal is asked and sent twice", async () => {
    const tcw = await restoredSession();
    world.revokeRefused.add(CID_A);
    const seen = openKey(() => "sign");
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(true);
    expect(asked(seen, CID_A)).toBe(2);
    expect(nodeRevokes()).toBe(2);
  });

  test("a failure inside OpenKey that is not a decline is asked twice, and the retry can succeed", async () => {
    const tcw = await restoredSession();
    const seen = openKey((_cid, n) => (n === 1 ? "fail" : "sign"));
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A])).toBe(false);
    expect(asked(seen, CID_A)).toBe(2);
    expect(world.revoked.has(CID_A)).toBe(true);
  });
});
