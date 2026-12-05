// Account erase (TC-4416): a secret call that is reading its value when the owner's requests are removed makes no
// call, writes nothing back to the sealed store and keeps no redactor in memory.
import { describe, expect, test } from "bun:test";
import type { CheckedApprovalResult, OpenKeyApprovalRequestV1 } from "@tinycloud/share-envelope/links";
import * as realLinks from "@tinycloud/share-envelope/links";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import type { Conn, GuardDeps } from "../fetch-guard";
import { isRecord } from "../guards";
import { type ApprovalLinks, type ReadValue, SecretGrants, type SecretReader } from "../secret-grants";
import type { GrantStore } from "../secret-store";

// Fake keys and values only.
const OWNER_KEY = privateKeyToAccount(`0x${"11".repeat(32)}`);
const OWNER = `did:pkh:eip155:1:${OWNER_KEY.address.toLowerCase()}`;
const BOT = "b".repeat(64);
const VALUE = "sk-test-FAKE-0123456789";
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 22, 12, 0);
const ID = "9c41e0d2a7b3f6c18e5d2a90";
const ASK = { name: "OPENAI_API_KEY", sites: ["api.openai.com"], header: "authorization", why: "To transcribe a call.", ownerDid: OWNER };
const CALL = { name: "OPENAI_API_KEY", method: "GET", url: "https://api.openai.com/v1/models", headers: { Authorization: "Bearer {{secret}}" } };

/** What OpenKey hands back for `request`, signed by the owner's wallet. */
async function grantFor(request: OpenKeyApprovalRequestV1): Promise<CheckedApprovalResult> {
  const address = OWNER_KEY.address;
  const expires = T0 + HOUR;
  const audience = request.targetDid;
  const recap = Buffer.from(JSON.stringify({
    att: {
      [`tinycloud:pkh:eip155:1:${address}:secrets/kv/vault/secrets/OPENAI_API_KEY`]: { "tinycloud.kv/get": [{}] },
      [`urn:tinycloud:encryption:did:pkh:eip155:1:${address}:default`]: { "tinycloud.encryption/decrypt": [{}] },
    },
    prf: [],
  })).toString("base64url");
  const siwe = createSiweMessage({
    domain: "openkey.so", address: address as `0x${string}`, uri: `${audience}#${audience.slice("did:key:".length)}`, version: "1", chainId: 1,
    nonce: "abcdefgh12345678", issuedAt: new Date(T0), expirationTime: new Date(expires), resources: [`urn:recap:${recap}`],
  });
  const signature = await OWNER_KEY.signMessage({ message: siwe });
  return {
    ownerDid: OWNER,
    delegationExpiresAt: new Date(expires).toISOString(),
    delegation: {
      siwe, signature, delegationCid: "bafy-delegation", spaceId: `tinycloud:pkh:eip155:1:${address}:secrets`, address, chainId: 1,
      verificationMethod: `${audience}#${audience.slice("did:key:".length)}`, delegationHeader: { Authorization: "Bearer fake-ucan" },
    },
  };
}

function setup() {
  const requests: OpenKeyApprovalRequestV1[] = [];
  let signed: CheckedApprovalResult | undefined;
  const links = {
    generateRelayKey: realLinks.generateRelayKey,
    signerFromJwk: realLinks.signerFromJwk,
    isApprovalClientError: realLinks.isApprovalClientError,
    createApprovalRequest: async (input: { request: OpenKeyApprovalRequestV1; expiresAt: Date }) => {
      requests.push(input.request);
      return { link: "https://openkey.so/a/req1#k", id: "req1", bodyCid: "bafy-body", expiresAt: input.expiresAt.toISOString(), record: { header: "h", signature: "s" } };
    },
    discoverApprovalResult: async () => ({ status: "ready", resultRef: "ref-req1", expiresAt: new Date(T0 + HOUR).toISOString() }),
    fetchApprovalResult: async () => ({}),
    openRelayResult: async () => ({}),
    checkApprovalResultBinding: () => signed!,
    ackApprovalResult: async () => "acknowledged",
  };
  const files = new Map<string, { botId: string; record: unknown }>();
  const store: GrantStore = {
    load: () => [...files].map(([id, file]) => ({ id, botId: file.botId, record: structuredClone(file.record) })),
    save: (id, botId, record) => void files.set(id, { botId, record: structuredClone(record) }),
    remove: id => void files.delete(id),
  };
  // The value is released only when the test says so: that is the call "in flight" while the erase runs.
  const { promise: gate, resolve: release } = Promise.withResolvers<ReadValue>();
  const { promise: started, resolve: reading } = Promise.withResolvers<void>();
  const reader: SecretReader = { read: async () => { reading(); return gate; }, forget: () => {} };
  const grants = new SecretGrants({
    store, reader, links: links as unknown as ApprovalLinks, now: () => T0,
    origins: { node: "https://node.example", linksApi: "https://links.example", openkey: "https://openkey.so", openkeyApi: "https://api.openkey.example" },
  });
  const sent: string[] = [];
  const net: GuardDeps = {
    lookup: async () => ["93.184.216.34"],
    connect: async (): Promise<Conn> => ({
      write: data => void sent.push(data),
      destroy: () => undefined,
      read: () => ({
        async *[Symbol.asyncIterator]() {
          yield new TextEncoder().encode("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}");
        },
      }),
    }),
  };
  return {
    grants, files, sent, net, started, release,
    async approve() {
      await grants.ask(BOT, ID, ASK);
      signed = await grantFor(requests[0]!);
      await grants.poll();
    },
  };
}

describe("an erase while a secret call is reading its value", () => {
  test("makes no call, leaves no sealed file and no redactor", async () => {
    const env = setup();
    await env.approve();
    expect(env.files.size).toBe(1);

    const call = env.grants.call(BOT, CALL, env.net);
    await env.started;
    env.grants.removeBot(BOT);
    expect(env.files.size).toBe(0);
    env.release({ value: VALUE });

    const outcome = await call;
    expect(outcome.outcome).toBe("not_asked");
    expect(env.sent).toEqual([]);
    expect(env.files.size).toBe(0);
    expect(env.grants.hasSecretInText(BOT, `echo ${VALUE}`)).toBe(false);
  });

  test("a call that is not erased still reads, calls and counts as before", async () => {
    const env = setup();
    await env.approve();
    const call = env.grants.call(BOT, CALL, env.net);
    await env.started;
    env.release({ value: VALUE });
    expect((await call).outcome).toBe("ok");
    expect(env.sent[0]).toContain(`Authorization: Bearer ${VALUE}`);
    expect(env.grants.hasSecretInText(BOT, `echo ${VALUE}`)).toBe(true);
    const saved = env.files.values().next().value?.record;
    expect(isRecord(saved) && isRecord(saved.calls) ? saved.calls.count : undefined).toBe(1);
  });
});
