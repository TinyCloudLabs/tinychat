import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { APP_ID } from "@tinyboilerplate/core";
import { extractFileText, type VaultExtractionStatus, type VaultFileInput } from "./extractFileText";

export const VAULT_UPLOADS_KV_PREFIX = `${APP_ID}/threads/uploads/`;
export const VAULT_UPLOADS_INDEX_KEY = `${VAULT_UPLOADS_KV_PREFIX}index.json`;
export const MAX_VAULT_INDEX_FILES = 200;

export interface VaultUploadedFileMeta {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  extractionStatus: VaultExtractionStatus;
  extractedChars: number;
  truncated: boolean;
  excerpt: string;
}

export interface VaultUploadedFileRecord extends VaultUploadedFileMeta {
  version: 1;
  extractedText: string;
}

interface VaultUploadsIndex {
  version: 1;
  files: VaultUploadedFileMeta[];
}

export function vaultFileRecordKey(id: string): string {
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) {
    throw new Error(`Invalid vault file id: ${id}`);
  }
  return `${VAULT_UPLOADS_KV_PREFIX}files/${id}.json`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapKvValue(res: unknown): unknown {
  if (!isRecord(res) || res.ok !== true) return undefined;
  const data = res.data;
  if (isRecord(data) && "data" in data) return data.data;
  return data;
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isKvNotFound(res: unknown): boolean {
  if (!isRecord(res) || res.ok !== false) return false;
  const err = res.error;
  if (!isRecord(err)) return false;
  const code = typeof err.code === "string" ? err.code : "";
  const message = typeof err.message === "string" ? err.message : "";
  const status = isRecord(err.meta) ? err.meta.status : undefined;
  if (/space not found/i.test(message)) return false;
  return status === 404 || /NOT_FOUND/i.test(code);
}

function kvErrorMessage(res: unknown, fallback: string): string {
  if (isRecord(res) && isRecord(res.error) && typeof res.error.message === "string" && res.error.message.trim()) {
    return res.error.message;
  }
  return fallback;
}

function normalizeMeta(candidate: unknown): VaultUploadedFileMeta | null {
  if (!isRecord(candidate)) return null;
  if (
    typeof candidate.id !== "string" ||
    !/^[a-zA-Z0-9_-]{4,80}$/.test(candidate.id) ||
    typeof candidate.name !== "string" ||
    typeof candidate.mimeType !== "string" ||
    typeof candidate.sizeBytes !== "number" ||
    typeof candidate.uploadedAt !== "string"
  ) {
    return null;
  }
  const extractionStatus: VaultExtractionStatus =
    candidate.extractionStatus === "extracted" ? "extracted" : "metadata_only";
  return {
    id: candidate.id,
    name: candidate.name,
    mimeType: candidate.mimeType,
    sizeBytes: candidate.sizeBytes,
    uploadedAt: candidate.uploadedAt,
    extractionStatus,
    extractedChars: typeof candidate.extractedChars === "number" ? candidate.extractedChars : 0,
    truncated: candidate.truncated === true,
    excerpt: typeof candidate.excerpt === "string" ? candidate.excerpt : "",
  };
}

function normalizeRecord(candidate: unknown): VaultUploadedFileRecord | null {
  const meta = normalizeMeta(candidate);
  if (!meta || !isRecord(candidate)) return null;
  if (candidate.version !== 1 || typeof candidate.extractedText !== "string") return null;
  return {
    version: 1,
    ...meta,
    extractedText: candidate.extractedText,
  };
}

function generateVaultFileId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `vf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function readIndex(tcw: TinyCloudWeb): Promise<VaultUploadedFileMeta[]> {
  const res: unknown = await tcw.kv.get(VAULT_UPLOADS_INDEX_KEY);
  if (isKvNotFound(res)) return [];
  if (!isRecord(res) || res.ok !== true) {
    throw new Error(kvErrorMessage(res, "Could not load your TinyCloud Vault files"));
  }
  const parsed = parseJsonValue(unwrapKvValue(res));
  if (!isRecord(parsed) || !Array.isArray(parsed.files)) return [];
  const files: VaultUploadedFileMeta[] = [];
  for (const item of parsed.files) {
    const meta = normalizeMeta(item);
    if (meta) files.push(meta);
  }
  return files;
}

async function writeIndex(tcw: TinyCloudWeb, files: VaultUploadedFileMeta[]): Promise<void> {
  const payload: VaultUploadsIndex = {
    version: 1,
    files: files.slice(0, MAX_VAULT_INDEX_FILES),
  };
  const res: unknown = await tcw.kv.put(VAULT_UPLOADS_INDEX_KEY, JSON.stringify(payload));
  if (!isRecord(res) || res.ok !== true) {
    throw new Error(kvErrorMessage(res, "Could not update your TinyCloud Vault file index"));
  }
}

export async function listVaultFiles(tcw: TinyCloudWeb): Promise<VaultUploadedFileMeta[]> {
  return readIndex(tcw);
}

export async function readVaultFile(
  tcw: TinyCloudWeb,
  id: string,
): Promise<VaultUploadedFileRecord | null> {
  const key = vaultFileRecordKey(id);
  const res: unknown = await tcw.kv.get(key);
  if (isKvNotFound(res)) return null;
  if (!isRecord(res) || res.ok !== true) {
    throw new Error(kvErrorMessage(res, "Could not read file from TinyCloud"));
  }
  const parsed = parseJsonValue(unwrapKvValue(res));
  return normalizeRecord(parsed);
}

export async function uploadVaultFile(
  tcw: TinyCloudWeb,
  file: VaultFileInput,
  options: { id?: string; uploadedAt?: string } = {},
): Promise<VaultUploadedFileRecord> {
  const extracted = await extractFileText(file);
  const id = options.id ?? generateVaultFileId();
  const key = vaultFileRecordKey(id);
  const uploadedAt = options.uploadedAt ?? new Date().toISOString();

  const meta: VaultUploadedFileMeta = {
    id,
    name: file.name,
    mimeType: extracted.mimeType,
    sizeBytes: extracted.sizeBytes,
    uploadedAt,
    extractionStatus: extracted.extractionStatus,
    extractedChars: extracted.extractedText.length,
    truncated: extracted.truncated,
    excerpt: extracted.excerpt,
  };
  const record: VaultUploadedFileRecord = {
    version: 1,
    ...meta,
    extractedText: extracted.extractedText,
  };

  // Sequential KV operations only (TinyCloud drops concurrent writes on one space).
  const putRes: unknown = await tcw.kv.put(key, JSON.stringify(record));
  if (!isRecord(putRes) || putRes.ok !== true) {
    throw new Error(kvErrorMessage(putRes, "Could not save file to TinyCloud"));
  }

  const current = await readIndex(tcw);
  const next = [meta, ...current.filter((item) => item.id !== id)];
  await writeIndex(tcw, next);

  return record;
}

export async function deleteVaultFile(
  tcw: TinyCloudWeb,
  id: string,
): Promise<VaultUploadedFileMeta[]> {
  const key = vaultFileRecordKey(id);
  const delRes: unknown = await tcw.kv.delete(key);
  if (!isKvNotFound(delRes) && (!isRecord(delRes) || delRes.ok !== true)) {
    throw new Error(kvErrorMessage(delRes, "Could not remove file from TinyCloud"));
  }

  const current = await readIndex(tcw);
  const next = current.filter((item) => item.id !== id);
  await writeIndex(tcw, next);
  return next;
}
