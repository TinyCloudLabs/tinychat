import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { parseCompactUcanAuthorization } from "@tinycloud/sdk-core";
import { signerFromSeed } from "@tinycloud/share-envelope/links";
import type { DelegatedAccess } from "@tinyboilerplate/server";
import type { VerifiedTranscriptWriter } from "../delegation-verify.js";
import { activateVerifiedDelegation } from "../portable-delegation.js";
import { READ_AREAS } from "../trustbot-reads/areas.js";
import {
  answerBytes,
  delegatedFilesKv,
  FILE_ANSWER_BYTES,
  FILE_TEXT_MAX_CHARS,
  listVaultFiles,
  readVaultFile,
  scopedFilesKv,
  VAULT_FILES_INDEX_KEY,
  VAULT_FILES_PREFIX,
  VaultFileStoreError,
} from "../trustbot-reads/files.js";
import { standingDelegatedAccess } from "../trustbot-reads/standing-access.js";
import { DstackStandingHolderDeriver } from "../trustbot-reads/standing-holder.js";

const address = `0x${"a".repeat(40)}`;
const owner = `did:pkh:eip155:1:${address}`;
const spaceId = `tinycloud:pkh:eip155:1:${address}:applications`;
const now = 1_800_000_000_000;
const originalCid = "bafkr4iagntqinkchbdimac2dd5q7c7djbiwibxcciphkd33wo25sp2cdjm";
const nodeSigner = signerFromSeed(Buffer.alloc(32, 97));
const config = {
  nodeOrigin: "https://node.example.test", backendOrigin: "https://backend.example.test",
  nodeDid: nodeSigner.did, renewerDid: signerFromSeed(Buffer.alloc(32, 99)).did,
};
const fileId = "0123456789abcdef0123456789abcdef";
const index = {
  version: 1,
  files: [{
    id: fileId, name: "notes.txt", mimeType: "text/plain", sizeBytes: 42, uploadedAt: "2026-12-14T16:58:00Z",
    extractionStatus: "extracted", extractedChars: 42, truncated: false, excerpt: "Quarterly notes",
  }],
};

function record(extractedText: string) {
  return JSON.stringify({
    version: 1, id: fileId, name: "notes.txt", mimeType: "text/plain", sizeBytes: extractedText.length,
    uploadedAt: "2026-12-14T16:58:00Z", extractionStatus: "extracted", extractedChars: extractedText.length,
    truncated: false, excerpt: extractedText.slice(0, 40), extractedText,
  });
}

describe("vault file reads through a delegated access", () => {
  test("a standing access scoped to the uploads resource reads the index at its stored key", async () => {
    const holder = await new DstackStandingHolderDeriver({ getKey: async () => Buffer.alloc(32, 92) })
      .derive(owner, "standing-approval-test-one", 1);
    const grant = {
      ownerDid: owner, holderDid: holder.did, originalCid, originalEnd: now / 1000 + 60,
      leaseCid: "test-lease-cid", leaseEnd: now / 1000 + 86_400, spaceId, areas: ["files"] as const,
    };
    const signed: string[] = [];
    const access = standingDelegatedAccess({
      config, grant, holder, now: () => now, resources: READ_AREAS.files, validUntil: now + 2_000,
      assertCurrent: async () => {},
      fetch: (async (_url: string, init: RequestInit) => {
        const { payload } = parseCompactUcanAuthorization(new Headers(init.headers).get("authorization")!);
        signed.push(...Object.keys(payload.att));
        return new Response(JSON.stringify(index), { headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const kv = delegatedFilesKv(async () => access as unknown as DelegatedAccess);

    expect(await listVaultFiles(kv, {})).toMatchObject({ files: [{ id: fileId, name: "notes.txt" }] });
    expect(signed).toEqual([`${spaceId}/kv/${VAULT_FILES_INDEX_KEY}`]);
  });

  test("an activated grant for the uploads resource reads each file at its stored key", async () => {
    // Stands in for the SDK's delegated KV: scoped to its one resource, it puts that path in front of a key unless
    // the read names another prefix.
    const scoped = VAULT_FILES_PREFIX.replace(/\/$/, "");
    const stored = new Map([[VAULT_FILES_INDEX_KEY, JSON.stringify(index)], [`${VAULT_FILES_PREFIX}files/${fileId}.json`, record("Quarterly notes")]]);
    const paths: string[] = [];
    const node = {
      useDelegation: async () => ({
        kv: {
          get: async (key: string, options?: { prefix?: string }) => {
            const prefix = options?.prefix ?? scoped;
            const path = prefix ? `${prefix}/${key}` : key;
            paths.push(path);
            const value = stored.get(path);
            return value === undefined
              ? { ok: false, error: { code: "KV_NOT_FOUND", service: "kv", message: `Key not found: ${key}` } }
              : { ok: true, data: { data: value, headers: {} } };
          },
        },
      }),
    };
    const verified: VerifiedTranscriptWriter = {
      cid: "bafkverified", authorization: "Bearer signed.jwt.bytes", ownerAddress: address, chainId: 1, spaceId,
      sessionDid: "did:key:z6MkSession", backendDid: `did:pkh:eip155:1:${address}`, policy: "trustbot-read",
      expiresAt: new Date(Date.now() + 86_400_000),
      resources: READ_AREAS.files.map(entry => ({ service: entry.service, space: spaceId, path: entry.path, actions: [...entry.actions] })),
    };
    const access = await activateVerifiedDelegation(node as unknown as TinyCloudNode, verified, { host: config.nodeOrigin });
    const kv = delegatedFilesKv(async () => access as unknown as DelegatedAccess);

    expect(await listVaultFiles(kv, {})).toMatchObject({ files: [{ id: fileId }] });
    expect(await readVaultFile(kv, { file: fileId })).toMatchObject({ id: fileId, text: "Quarterly notes", truncated: false });
    expect(paths).toEqual([VAULT_FILES_INDEX_KEY, `${VAULT_FILES_PREFIX}files/${fileId}.json`]);
  });

  test("a node failure other than a missing key or a refusal carries its code and status", async () => {
    const access = {
      kv: {
        get: async () => ({ ok: false, error: { code: "NETWORK_ERROR", service: "kv", message: "failed", meta: { status: 502 } } }),
      },
    } as unknown as DelegatedAccess;
    const failure = await listVaultFiles(delegatedFilesKv(async () => access), {}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VaultFileStoreError);
    expect(failure).toMatchObject({ code: "NETWORK_ERROR", status: 502 });
  });
});

describe("read_vault_file answer size", () => {
  const readText = (text: string, maxChars?: number) => {
    const kv = scopedFilesKv({ getText: async () => record(text) });
    return readVaultFile(kv, { file: fileId, ...(maxChars === undefined ? {} : { maxChars }) });
  };

  test("the largest request is clamped to the character limit", async () => {
    const result = await readText("plain words ".repeat(10_000), 60_000);
    expect(result.text.length).toBe(FILE_TEXT_MAX_CHARS);
    expect(result.truncated).toBe(true);
    expect(answerBytes(result)).toBeLessThanOrEqual(FILE_ANSWER_BYTES);
  });

  for (const [label, unit] of [["escaped", "\"\\\n"], ["multi-byte", "文字"], ["control", "\u0001"]] as const) {
    test(`${label} text is clipped to an answer the gateway accepts`, async () => {
      const result = await readText(unit.repeat(40_000));
      expect(result.text.length).toBeGreaterThan(0);
      expect(result.truncated).toBe(true);
      expect(answerBytes(result)).toBeLessThanOrEqual(FILE_ANSWER_BYTES);
      expect(FILE_ANSWER_BYTES).toBeLessThan(64 * 1024);
    });
  }

  test("a clip never ends on half of a surrogate pair", async () => {
    expect(await readText("😀😀", 3)).toMatchObject({ text: "😀", truncated: true });
    for (let pad = 0; pad < 8; pad++) {
      const result = await readText(`${"\u0001".repeat(pad)}${"\u0001😀".repeat(20_000)}`);
      expect(answerBytes(result)).toBeLessThanOrEqual(FILE_ANSWER_BYTES);
      expect(/[\uD800-\uDBFF]$/.test(result.text)).toBe(false);
    }
  });

  test("short text is returned whole", async () => {
    expect(await readText("Quarterly notes")).toMatchObject({ text: "Quarterly notes", truncated: false });
  });
});
