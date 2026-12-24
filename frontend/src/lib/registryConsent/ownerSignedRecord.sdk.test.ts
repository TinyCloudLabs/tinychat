// Repairing and emptying the owner's registry record on the sessions a user really has: a page reload restores the session
// with a wallet that cannot sign (readOnlyAccountProvider), and the SDK asks that wallet for the owner's signature of the
// new record. Real web SDK and real signatures; only the node and the registry are answered by fetch.
// Fixture: test-fixtures/restoredSession.fixture.ts.
import { beforeEach, describe, expect, test } from "bun:test";
import type { EIP1193Provider } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  canonicalLocationPayloadV2, signLocationRecordV2, validateLocationRecordV2Payload, verifyLocationRecordV2, type LocationRecordV2Payload,
} from "@tinycloud/sdk-core";
import { atOrigin } from "@/test/productOrigin";
import { markReadOnlySession, readOnlyAccountProvider } from "@/lib/replication/readOnlyAccountProvider";
import {
  ACCOUNT, ADDRESS, CID_A, NODE_PUBLIC, OTHER_ACCOUNT, backend, openkey, registry, restoredSession, revocation, signedInSession,
  signingWallet, useRestoredWorld,
} from "../../../test-fixtures/restoredSession.fixture";
import { clearOwnerRegistryRecord, registryClearRetryable } from "./clear";
import { registryPublishConfig } from "./config";
import { acceptsOwnerRecord, withOwnerRecordSignature, type OwnerRecordKind } from "./ownerSignedRecord";
import { repairStorageSettings } from "./repair";

useRestoredWorld();

const ONE = "https://tinycloud.one";
const DID = `did:pkh:eip155:1:${ADDRESS}`;
const NODE_DID = NODE_PUBLIC.nodeDid;
const EARLIER_SPACES = ["default", "applications", "account", "secrets", "public", "agents"];
const NEW_SPACES = ["credentials", "files-for-you", "messages"];
const hooks = { registryPublish: registryPublishConfig().registryPublish };
const hex = (text: string) => `0x${Buffer.from(text).toString("hex")}`;

/** A record that lists `names` on the fixture's node, or an empty one, with `fields` changed. */
function record(names: string[], fields: Partial<LocationRecordV2Payload> = {}): LocationRecordV2Payload {
  const listed = names.length > 0;
  return {
    version: 2,
    subject: DID,
    nodes: listed ? [{ did: NODE_DID, url: "http://127.0.0.1:9" }] : [],
    spaces: names.map((name) => ({ space: `tinycloud:pkh:eip155:1:${ADDRESS}:${name}`, nodes: [{ did: NODE_DID, mode: "read-write" as const }] })),
    encryptionNode: listed ? NODE_DID : null,
    updated_at: "2026-12-05T10:00:00.000Z",
    sequence: 0,
    ...fields,
  };
}
const canonical = (payload: LocationRecordV2Payload) => canonicalLocationPayloadV2(validateLocationRecordV2Payload(payload));
const spaceNames = (payload: LocationRecordV2Payload) => payload.spaces.map(({ space }) => space.split(":").pop()!);

const repair = (tcw: TinyCloudWeb, connect: unknown) => repairStorageSettings(tcw, ONE, async () => { throw new Error("sent to TinyCloud One"); }, connect as never);
const clear = (tcw: TinyCloudWeb, connect: unknown) => clearOwnerRegistryRecord(tcw, undefined, async () => "absent", connect as never);
/** OpenKey, connected for the owner, whose approval ends in `error`. */
const openkeyFailing = (error: Error) => async () => ({ address: ADDRESS, openkey: { signMessage: async () => { throw error; } } });
const declined = () => Object.assign(new Error("declined"), { code: "USER_CANCELLED" });

/** Outside the call the restored session's wallet signs nothing, whatever it is asked for. */
async function closed(tcw: TinyCloudWeb) {
  const provider = (tcw as unknown as { provider: EIP1193Provider }).provider;
  for (const message of [canonical(record(EARLIER_SPACES)), canonical(record([]))]) {
    await expect(provider.request({ method: "personal_sign", params: [hex(message), ADDRESS] })).rejects.toMatchObject({ code: 4200 });
  }
  await expect(provider.request({ method: "eth_requestAccounts", params: [] })).rejects.toMatchObject({ code: 4200 });
}

beforeEach(async () => {
  atOrigin(ONE);
  // The record an account published ahead of the new spaces.
  registry.record = await signLocationRecordV2(record(EARLIER_SPACES), { type: "did:pkh", signMessage: (message) => ACCOUNT.signMessage({ message }) });
  // The clear reads the registry back at its public address.
  backend.answer = (url) => url.pathname.includes("/v2/locations/") && registry.record ? Response.json({ record: registry.record }) : Response.json({ error: "location record not found" }, { status: 404 });
});

describe("repairing the record on a restored session", () => {
  test("adds the new spaces with one OpenKey connect and one approval, of exactly the record that is written", async () => {
    const tcw = await restoredSession(hooks);
    const { seen, connect } = openkey();
    expect(await tcw.inspectOwnerRegistryRecord()).toBe("incomplete");
    expect(await repair(tcw, connect)).toBe("repaired");
    expect(seen.connects).toBe(1);
    expect(seen.approvals).toHaveLength(1);
    expect(registry.puts).toHaveLength(1);
    const written = registry.puts[0]!;
    const { signature: _signature, ...payload } = written;
    expect(seen.approvals[0]).toBe(canonical(payload));
    expect(written.sequence).toBe(1);
    expect(spaceNames(written).sort()).toEqual([...EARLIER_SPACES, ...NEW_SPACES].sort());
    expect(await verifyLocationRecordV2(written)).toBe(true);
    expect(await tcw.inspectOwnerRegistryRecord()).toBe("complete");
    await closed(tcw);
  });

  test("closing OpenKey's approval is \"declined\", nothing is written, and the next try repairs", async () => {
    const tcw = await restoredSession(hooks);
    expect(await repair(tcw, openkeyFailing(declined()))).toBe("declined");
    expect(registry.puts).toEqual([]);
    await closed(tcw);
    expect(await repair(tcw, openkey().connect)).toBe("repaired");
  });

  test("closing OpenKey as it connects is \"declined\" too", async () => {
    const tcw = await restoredSession(hooks);
    expect(await repair(tcw, async () => { throw declined(); })).toBe("declined");
    expect(registry.puts).toEqual([]);
  });

  test("an approval that fails is a failure, not a decline", async () => {
    const tcw = await restoredSession(hooks);
    expect(await repair(tcw, openkeyFailing(new Error("network")))).toBe("unavailable");
    expect(registry.puts).toEqual([]);
    await closed(tcw);
  });

  test("a key of another owner signs nothing", async () => {
    const tcw = await restoredSession(hooks);
    const { seen, connect } = openkey(OTHER_ACCOUNT);
    expect(await repair(tcw, connect)).toBe("unavailable");
    expect(seen.approvals).toEqual([]);
    expect(registry.puts).toEqual([]);
    await closed(tcw);
  });
});

describe("emptying the record on a restored session", () => {
  test("writes an empty record with one OpenKey connect and one approval, and the read-back passes", async () => {
    const tcw = await restoredSession(hooks);
    const { seen, connect } = openkey();
    expect(await clear(tcw, connect)).toEqual({ status: "ok" });
    expect(seen.connects).toBe(1);
    expect(seen.approvals).toHaveLength(1);
    expect(registry.puts).toHaveLength(1);
    const { signature: _signature, ...payload } = registry.puts[0]!;
    expect(seen.approvals[0]).toBe(canonical(payload));
    expect(payload).toMatchObject({ nodes: [], spaces: [], encryptionNode: null, sequence: 1 });
    await closed(tcw);
  });

  test("closing OpenKey's approval is \"declined\", offers another try, and writes nothing", async () => {
    const tcw = await restoredSession(hooks);
    const result = await clear(tcw, openkeyFailing(declined()));
    expect(result).toEqual({ status: "failed", reason: "declined" });
    expect(registryClearRetryable(result)).toBe(true);
    expect(registry.puts).toEqual([]);
    await closed(tcw);
  });

  test("an approval that fails is a failure, not a decline", async () => {
    const tcw = await restoredSession(hooks);
    expect(await clear(tcw, openkeyFailing(new Error("network")))).toEqual({ status: "failed", reason: "unavailable" });
    expect(registry.puts).toEqual([]);
  });
});

describe("on a session whose wallet signs", () => {
  test("repair and clear use its own wallet and ask OpenKey for nothing", async () => {
    const tcw = await signedInSession(hooks);
    const { seen, connect } = openkey();
    expect(await repair(tcw, connect)).toBe("repaired");
    expect(await clear(tcw, connect)).toEqual({ status: "ok" });
    expect(registry.puts).toHaveLength(2);
    expect(seen).toEqual({ connects: 0, approvals: [] });
  });

  test("a wallet request the owner rejects is \"declined\"", async () => {
    let rejecting = false;
    const wallet = {
      ...signingWallet,
      request: async (args: { method: string; params?: unknown[] }) => {
        if (rejecting && args.method === "personal_sign") throw Object.assign(new Error("User rejected the request"), { code: 4001 });
        return signingWallet.request(args as never);
      },
    } as EIP1193Provider;
    const tcw = await signedInSession(hooks, wallet);
    rejecting = true;
    expect(await repair(tcw, openkey().connect)).toBe("declined");
    expect(await clear(tcw, openkey().connect)).toEqual({ status: "failed", reason: "declined" });
    expect(registry.puts).toEqual([]);
  });
});

describe("the message a restored session signs", () => {
  const listed = record(EARLIER_SPACES);
  const empty = record([]);
  /** Every one is refused for a repair and for a clear. */
  const refused: Record<string, string> = {
    "a sign-in or revocation message": revocation(CID_A),
    "plain text": "Approve",
    "JSON that is no record": JSON.stringify({ approve: true }),
    "a repair for another owner": canonical({ ...listed, subject: `did:pkh:eip155:1:${OTHER_ACCOUNT.address}`, spaces: listed.spaces.map((entry) => ({ ...entry, space: entry.space.replace(ADDRESS, OTHER_ACCOUNT.address) })) }),
    "a clear for another owner": canonical({ ...empty, subject: `did:pkh:eip155:1:${OTHER_ACCOUNT.address}` }),
    "the owner's record in other bytes": JSON.stringify(JSON.parse(canonical(listed)), null, 2),
    "an empty record in other bytes": ` ${canonical(empty)}`,
    "a record with one more field": JSON.stringify({ ...listed, note: "x" }),
    "a record of another version": JSON.stringify({ ...listed, version: 1 }),
    "a record with servers and no spaces": JSON.stringify({ ...listed, spaces: [] }),
  };

  test("a repair signs a record with spaces, a clear signs an empty one, and neither signs the other's", () => {
    expect(acceptsOwnerRecord(canonical(listed), DID, "repair")).toBe(true);
    expect(acceptsOwnerRecord(canonical(empty), DID, "clear")).toBe(true);
    expect(acceptsOwnerRecord(canonical(listed), DID, "clear")).toBe(false);
    expect(acceptsOwnerRecord(canonical(empty), DID, "repair")).toBe(false);
  });

  test("the owner's address matches in any letter case, and with no owner nothing is signed", () => {
    expect(acceptsOwnerRecord(canonical(listed), DID.toLowerCase(), "repair")).toBe(true);
    expect(acceptsOwnerRecord(canonical(listed), undefined, "repair")).toBe(false);
  });

  /**
   * A restored client whose call asks for `message` through the wallet (this SDK), or through the signer it is handed (an
   * SDK whose call takes one); both must refuse it and leave OpenKey closed.
   */
  async function ask(message: string, kind: OwnerRecordKind) {
    const provider = readOnlyAccountProvider(ADDRESS);
    const client = { did: DID, provider, session: () => ({ address: ADDRESS, chainId: 1, sessionKey: "key" }) };
    markReadOnlySession(client as never);
    const { seen, connect } = openkey();
    const answer = async (sign: () => Promise<unknown>) => { try { return String(await sign()); } catch { return "refused"; } };
    const answers = await withOwnerRecordSignature(client, kind, async (options) => [
      await answer(() => provider.request({ method: "personal_sign", params: [hex(message), ADDRESS] })),
      await answer(() => options!.signer(message)),
    ], connect as never);
    return { answers, seen };
  }

  for (const [name, message] of Object.entries(refused)) {
    test(`${name} is refused`, async () => {
      for (const kind of ["repair", "clear"] as const) {
        const { answers, seen } = await ask(message, kind);
        expect(answers).toEqual(["refused", "refused"]);
        expect(seen).toEqual({ connects: 0, approvals: [] });
      }
    });
  }

  test("the signer handed to the SDK signs the owner's record through OpenKey", async () => {
    const message = canonical(listed);
    const { answers, seen } = await ask(message, "repair");
    expect(answers[1]).toBe(await ACCOUNT.signMessage({ message }));
    expect(new Set(seen.approvals)).toEqual(new Set([message]));
  });
});
