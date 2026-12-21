// Sealed records for secret requests: one file per request under the gateway's own volume, AES-256-GCM with the key
// from dstack (dstack-key.ts), a random 96-bit nonce per write, and the request id and bot id as associated data,
// so a file can't be renamed onto another request or bot. Writes go through a temporary file, fsync and rename, as
// the budget file does. Deleting a request unlinks its file; nothing else holds a copy (the volume has no backups).

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./guards";
import { BOT_ID } from "./owner";

export const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** A file found at start. `record` is missing when it no longer opens (another key, or damaged). */
export interface SealedEntry {
  id: string;
  botId: string;
  record?: unknown;
}

export interface GrantStore {
  load(): SealedEntry[];
  save(id: string, botId: string, record: unknown): void;
  remove(id: string): void;
}

const aad = (id: string, botId: string) => Buffer.from(`${id}\n${botId}`);

/** A store on disk, which can also open one record without opening the others. */
export interface SealedStore extends GrantStore {
  read(id: string): SealedEntry | undefined;
}

export function sealedGrantStore(dir: string, key: Uint8Array): SealedStore {
  if (key.length !== 32) throw new Error("the sealing key must be 32 bytes");
  const file = (id: string) => join(dir, `${id}.json`);
  function read(id: string): SealedEntry | undefined {
    if (!REQUEST_ID.test(id)) return undefined;
    let sealed: unknown;
    try {
      sealed = JSON.parse(readFileSync(file(id), "utf8"));
    } catch {
      return undefined; // a write cut short never renamed into place; anything else here is not ours
    }
    if (!isRecord(sealed) || typeof sealed.botId !== "string" || !BOT_ID.test(sealed.botId)) return undefined;
    const botId = sealed.botId;
    try {
      const nonce = Buffer.from(String(sealed.nonce), "base64");
      const data = Buffer.from(String(sealed.data), "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(aad(id, botId));
      decipher.setAuthTag(data.subarray(data.length - 16));
      const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
      return { id, botId, record: JSON.parse(plain.toString("utf8")) };
    } catch {
      return { id, botId };
    }
  }
  return {
    read,
    load() {
      if (!existsSync(dir)) return [];
      return readdirSync(dir).flatMap(name => {
        const entry = name.endsWith(".json") ? read(name.slice(0, -5)) : undefined;
        return entry ? [entry] : [];
      });
    },
    save(id, botId, record) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad(id, botId));
      const data = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final(), cipher.getAuthTag()]);
      const fresh = `${file(id)}.new`;
      const handle = openSync(fresh, "w", 0o600);
      try {
        writeSync(handle, JSON.stringify({ v: 1, botId, nonce: nonce.toString("base64"), data: data.toString("base64") }));
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(fresh, file(id));
      syncDir(dir);
    },
    remove(id) {
      removeSealedRecord(dir, id);
    },
  };
}

/** Remove one sealed record without requiring its decryption key, including an incomplete replacement. */
export function removeSealedRecord(dir: string, id: string) {
  if (!REQUEST_ID.test(id)) throw new Error("invalid_record_id");
  const file = join(dir, `${id}.json`);
  if (!existsSync(file) && !existsSync(file + ".new")) return;
  rmSync(file + ".new", { force: true });
  rmSync(file, { force: true });
  syncDir(dir);
}

/**
 * Account erase when the sealing key is not available (the key service was down at start): removes every file that
 * names one of these bots, a half-written one included, without opening it. The bot id is the only field in the clear.
 * Files that are not valid JSON are left, since nothing says whose they are.
 */
export function removeSealedFor(dir: string, botIds: readonly string[]): void {
  if (!existsSync(dir)) return;
  const ids = new Set(botIds);
  let removed = false;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") && !name.endsWith(".json.new")) continue;
    let sealed: unknown;
    try {
      sealed = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(sealed) || typeof sealed.botId !== "string" || !ids.has(sealed.botId)) continue;
    rmSync(join(dir, name), { force: true });
    removed = true;
  }
  if (removed) syncDir(dir);
}

function syncDir(dir: string): void {
  const handle = openSync(dir, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}
