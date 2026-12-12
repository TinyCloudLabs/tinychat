import { describe, expect, test } from "bun:test";
import { APP_ID } from "@tinyboilerplate/core";
import { READ_AREAS } from "../trustbot-reads/areas.js";
import {
  listVaultFiles,
  readVaultFile,
  runVaultFileTool,
  scopedFilesKv,
  VAULT_FILES_INDEX_KEY,
  VAULT_FILES_PREFIX,
  VaultFileReadError,
} from "../trustbot-reads/files.js";

describe("trustbot-reads/files", () => {
  test("scopedFilesKv blocks paths outside threads/uploads/", async () => {
    const kv = scopedFilesKv({
      async getText() {
        return "secret";
      },
    });
    await expect(kv.getText(`${APP_ID}/connectors/fireflies/secret`)).rejects.toMatchObject({
      code: "out_of_scope",
    });
    await expect(kv.getText(`${APP_ID}/threads/bots/v1/main/msg`)).rejects.toMatchObject({
      code: "out_of_scope",
    });
    await expect(kv.getText(`${VAULT_FILES_PREFIX}../secret`)).rejects.toMatchObject({
      code: "out_of_scope",
    });
  });

  test("meetings, feed_chats, and telegram read grants never cover files prefix (threads/uploads/)", () => {
    for (const area of ["meetings", "feed_chats", "telegram"] as const) {
      for (const perm of READ_AREAS[area]) {
        if (perm.service !== "kv") continue;
        expect(VAULT_FILES_PREFIX.startsWith(perm.path)).toBe(false);
        expect(perm.path.startsWith(VAULT_FILES_PREFIX)).toBe(false);
      }
    }
  });

  test("list_vault_files filters by query and handles missing index", async () => {
    const store = new Map<string, string>();
    const kv = scopedFilesKv({ async getText(k) { return store.get(k); } });

    expect(await listVaultFiles(kv, {})).toEqual({ files: [] });

    store.set(
      VAULT_FILES_INDEX_KEY,
      JSON.stringify({
        version: 1,
        files: [
          {
            id: "file_runway",
            name: "Q3-Runway.xlsx",
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            sizeBytes: 2048,
            uploadedAt: "2026-12-11T17:00:00Z",
            extractionStatus: "extracted",
            extractedChars: 400,
            truncated: false,
            excerpt: "Runway 18 months",
          },
          {
            id: "file_bloodwork",
            name: "Bloodwork.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1024,
            uploadedAt: "2026-12-11T16:00:00Z",
            extractionStatus: "extracted",
            extractedChars: 200,
            truncated: false,
            excerpt: "Vitamin D normal",
          },
        ],
      }),
    );

    const filtered = JSON.parse(await runVaultFileTool("list_vault_files", { query: "runway" }, kv));
    expect(filtered.files).toHaveLength(1);
    expect(filtered.files[0].id).toBe("file_runway");
  });

  test("read_vault_file validates id, returns text, and truncates safely", async () => {
    const store = new Map<string, string>();
    const kv = scopedFilesKv({ async getText(k) { return store.get(k); } });

    await expect(readVaultFile(kv, { file: "../bad" })).rejects.toBeInstanceOf(VaultFileReadError);
    await expect(readVaultFile(kv, { file: "missing_file_1" })).rejects.toMatchObject({
      code: "not_found",
    });

    store.set(
      `${VAULT_FILES_PREFIX}files/file_runway.json`,
      JSON.stringify({
        version: 1,
        id: "file_runway",
        name: "Q3-Runway.xlsx",
        mimeType: "text/markdown",
        sizeBytes: 120,
        uploadedAt: "2026-12-11T17:00:00Z",
        extractionStatus: "extracted",
        extractedChars: 50,
        truncated: false,
        excerpt: "Summary",
        extractedText: "abcdefghij".repeat(5),
      }),
    );

    const res = JSON.parse(await runVaultFileTool("read_vault_file", { file: "file_runway", maxChars: 12 }, kv));
    expect(res.text).toBe("abcdefghijab");
    expect(res.truncated).toBe(true);
  });
});
