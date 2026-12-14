import { describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { strToU8 } from "fflate";
import {
  deleteVaultFile,
  listVaultFiles,
  readVaultFile,
  uploadVaultFile,
  VAULT_UPLOADS_INDEX_KEY,
  vaultFileRecordKey,
} from "./vaultFileStore";

function makeFakeTinyCloud() {
  const entries = new Map<string, string>();
  const tcw = {
    kv: {
      get: async (key: string) => {
        const val = entries.get(key);
        if (val === undefined) return { ok: false, error: { code: "KV_NOT_FOUND", message: "Key not found" } };
        return { ok: true, data: { data: val } };
      },
      put: async (key: string, value: string) => {
        entries.set(key, typeof value === "string" ? value : JSON.stringify(value));
        return { ok: true };
      },
      delete: async (key: string) => {
        entries.delete(key);
        return { ok: true };
      },
    },
  } as unknown as TinyCloudWeb;
  return { tcw, entries };
}

describe("vaultFileStore", () => {
  test("returns empty list when uploads index does not exist", async () => {
    const { tcw } = makeFakeTinyCloud();
    expect(await listVaultFiles(tcw)).toEqual([]);
  });

  test("uploads, lists, reads, and deletes files in TinyCloud KV", async () => {
    const { tcw, entries } = makeFakeTinyCloud();
    const content = "# Investor Update\n\nARR grew 34% in Q3.";
    const bytes = strToU8(content);

    const saved = await uploadVaultFile(
      tcw,
      {
        name: "Investor-Update.md",
        type: "text/markdown",
        size: bytes.byteLength,
        arrayBuffer: async () => bytes.slice().buffer,
        text: async () => content,
      },
      { id: "file_q3_update", uploadedAt: "2026-12-11T17:00:00.000Z" },
    );

    expect(saved.id).toBe("file_q3_update");
    expect(saved.extractionStatus).toBe("extracted");
    expect(saved.extractedChars).toBe(content.length);
    expect(VAULT_UPLOADS_INDEX_KEY.startsWith("xyz.tinycloud.tinychat/threads/uploads/")).toBe(true);
    expect(VAULT_UPLOADS_INDEX_KEY.includes("/connectors/")).toBe(false);
    expect(entries.has(vaultFileRecordKey("file_q3_update"))).toBe(true);
    expect(entries.has(VAULT_UPLOADS_INDEX_KEY)).toBe(true);

    const listed = await listVaultFiles(tcw);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.name).toBe("Investor-Update.md");

    const readBack = await readVaultFile(tcw, "file_q3_update");
    expect(readBack?.extractedText).toBe(content);

    const remaining = await deleteVaultFile(tcw, "file_q3_update");
    expect(remaining).toEqual([]);
    expect(await readVaultFile(tcw, "file_q3_update")).toBeNull();
  });
});
