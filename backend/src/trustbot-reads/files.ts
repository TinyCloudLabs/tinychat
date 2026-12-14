// TrustBot's read-only access to files uploaded by the owner into their TinyCloud Vault (`files` area).
// Every read is restricted to `xyz.tinycloud.tinychat/threads/uploads/` through the owner's grant.
import { APP_ID } from "@tinyboilerplate/core";
import { isKvMissingKeyResult, type DelegatedAccess } from "@tinyboilerplate/server";

export const VAULT_FILES_PREFIX = `${APP_ID}/threads/uploads/`;
export const VAULT_FILES_INDEX_KEY = `${VAULT_FILES_PREFIX}index.json`;

export const FILES_LIST_DEFAULT = 20;
export const FILES_LIST_MAX = 50;
export const FILE_TEXT_DEFAULT_CHARS = 16_000;
export const FILE_TEXT_MAX_CHARS = 16_000;
/**
 * The most bytes one read_vault_file answer may take once the route wraps it (`{"ok":true,"text":"<this JSON>"}`).
 * The gateway accepts 64 KiB per answer; this leaves room for the wrapper and for JSON escaping.
 */
export const FILE_ANSWER_BYTES = 56 * 1024;
const QUERY_CHARS = 100;
const FILE_ID_PATTERN = /^[a-zA-Z0-9_-]{4,80}$/;

export interface FilesKv {
  getText(key: string): Promise<string | undefined>;
}

export class VaultFileReadError extends Error {
  constructor(readonly code: "invalid" | "not_found" | "out_of_scope" | "rejected") {
    super(code);
    this.name = "VaultFileReadError";
  }
}

/** The node answered a file read with something other than the value, a missing key or a refusal. */
export class VaultFileStoreError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super("vault_file_read_failed");
    this.name = "VaultFileStoreError";
  }
}

export function scopedFilesKv(inner: FilesKv): FilesKv {
  return {
    async getText(key) {
      if (!key.startsWith(VAULT_FILES_PREFIX) || key.includes("..")) {
        throw new VaultFileReadError("out_of_scope");
      }
      return inner.getText(key);
    },
  };
}

export function delegatedFilesKv(access: (resource: string) => Promise<DelegatedAccess>): FilesKv {
  return scopedFilesKv({
    async getText(key) {
      const delegated = await access(VAULT_FILES_PREFIX);
      // `key` is the full path. An access scoped to the one uploads resource otherwise puts that resource's path in
      // front of the key again, so the empty prefix keeps the read on the key the owner's upload was stored under.
      const result = await delegated.kv.get<unknown>(key, { prefix: "" });
      if (isKvMissingKeyResult(result, key)) return undefined;
      if (!result.ok) {
        const status = (result.error as { meta?: { status?: unknown } }).meta?.status;
        if (status === 401 || status === 403) throw new VaultFileReadError("rejected");
        throw new VaultFileStoreError(result.error.code, typeof status === "number" ? status : undefined);
      }
      const value = result.data.data;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new VaultFileReadError("invalid");
  }
  return Math.min(value, max);
}

export interface VaultFileListItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  extractionStatus: "extracted" | "metadata_only";
  extractedChars: number;
  truncated: boolean;
  excerpt: string;
}

export async function listVaultFiles(
  kv: FilesKv,
  args: { query?: unknown; limit?: unknown },
): Promise<{ files: VaultFileListItem[] }> {
  const limit = count(args.limit, FILES_LIST_DEFAULT, FILES_LIST_MAX);
  let query: string | undefined;
  if (args.query !== undefined && args.query !== null) {
    if (typeof args.query !== "string" || args.query.length > QUERY_CHARS) {
      throw new VaultFileReadError("invalid");
    }
    const trimmed = args.query.trim().toLowerCase();
    if (trimmed) query = trimmed;
  }

  const raw = await kv.getText(VAULT_FILES_INDEX_KEY);
  if (raw === undefined) return { files: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { files: [] };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.files)) return { files: [] };

  const files: VaultFileListItem[] = [];
  for (const candidate of parsed.files) {
    if (!isRecord(candidate)) continue;
    if (
      typeof candidate.id !== "string" ||
      !FILE_ID_PATTERN.test(candidate.id) ||
      typeof candidate.name !== "string" ||
      typeof candidate.mimeType !== "string" ||
      typeof candidate.sizeBytes !== "number" ||
      typeof candidate.uploadedAt !== "string"
    ) {
      continue;
    }
    const item: VaultFileListItem = {
      id: candidate.id,
      name: candidate.name.slice(0, 200),
      mimeType: candidate.mimeType.slice(0, 120),
      sizeBytes: candidate.sizeBytes,
      uploadedAt: candidate.uploadedAt.slice(0, 64),
      extractionStatus: candidate.extractionStatus === "extracted" ? "extracted" : "metadata_only",
      extractedChars: typeof candidate.extractedChars === "number" ? candidate.extractedChars : 0,
      truncated: candidate.truncated === true,
      excerpt: typeof candidate.excerpt === "string" ? candidate.excerpt.slice(0, 320) : "",
    };
    if (query) {
      const matches =
        item.name.toLowerCase().includes(query) ||
        item.excerpt.toLowerCase().includes(query);
      if (!matches) continue;
    }
    files.push(item);
    if (files.length >= limit) break;
  }
  return { files };
}

export async function readVaultFile(
  kv: FilesKv,
  args: { file?: unknown; maxChars?: unknown },
): Promise<{
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  extractionStatus: "extracted" | "metadata_only";
  truncated: boolean;
  text: string;
}> {
  if (typeof args.file !== "string" || !FILE_ID_PATTERN.test(args.file)) {
    throw new VaultFileReadError("invalid");
  }
  const maxChars = count(args.maxChars, FILE_TEXT_DEFAULT_CHARS, FILE_TEXT_MAX_CHARS);
  const raw = await kv.getText(`${VAULT_FILES_PREFIX}files/${args.file}.json`);
  if (raw === undefined) throw new VaultFileReadError("not_found");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VaultFileReadError("not_found");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.id !== "string" ||
    typeof parsed.name !== "string" ||
    typeof parsed.mimeType !== "string" ||
    typeof parsed.sizeBytes !== "number" ||
    typeof parsed.uploadedAt !== "string" ||
    typeof parsed.extractedText !== "string"
  ) {
    throw new VaultFileReadError("not_found");
  }

  const base = {
    id: parsed.id,
    name: parsed.name.slice(0, 200),
    mimeType: parsed.mimeType.slice(0, 120),
    sizeBytes: parsed.sizeBytes,
    uploadedAt: parsed.uploadedAt.slice(0, 64),
    extractionStatus: parsed.extractionStatus === "extracted" ? ("extracted" as const) : ("metadata_only" as const),
  };
  const source = parsed.extractedText;
  const answer = (chars: number) => ({ ...base, truncated: parsed.truncated === true || chars < source.length, text: source.slice(0, chars) });
  // Clip to the character limit, then further if escaping or multi-byte text would make the answer too large to deliver.
  let chars = Math.min(source.length, maxChars);
  if (answerBytes(answer(chars)) > FILE_ANSWER_BYTES) {
    let low = 0;
    let high = chars;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (answerBytes(answer(mid)) <= FILE_ANSWER_BYTES) low = mid;
      else high = mid - 1;
    }
    chars = low;
  }
  // Never end on half of a surrogate pair.
  if (chars > 0 && chars < source.length && /[\uD800-\uDBFF]/.test(source[chars - 1]!)) chars--;
  return answer(chars);
}

/** The bytes of the route's answer around this result: `{"ok":true,"text":"<JSON of result>"}`. */
export function answerBytes(result: unknown): number {
  return Buffer.byteLength(JSON.stringify({ ok: true, text: JSON.stringify(result) }), "utf8");
}

export const TRUSTBOT_FILE_TOOLS = ["list_vault_files", "read_vault_file"] as const;
export type VaultFileTool = (typeof TRUSTBOT_FILE_TOOLS)[number];

export function isVaultFileTool(name: string): name is VaultFileTool {
  return TRUSTBOT_FILE_TOOLS.some((tool) => tool === name);
}

export async function runVaultFileTool(
  tool: VaultFileTool,
  args: Record<string, unknown>,
  kv: FilesKv,
): Promise<string> {
  switch (tool) {
    case "list_vault_files":
      return JSON.stringify(await listVaultFiles(kv, args));
    case "read_vault_file":
      return JSON.stringify(await readVaultFile(kv, args));
  }
}
