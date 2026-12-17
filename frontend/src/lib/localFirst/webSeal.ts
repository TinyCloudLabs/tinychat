/**
 * Local IndexedDB sealing with non-extractable WebCrypto keys.
 *
 * Keys (`AES-GCM` 256-bit for payload confidentiality/integrity and `HMAC` SHA-256
 * for deterministic lookup keys) are generated with `extractable: false` and stored
 * via IndexedDB structured cloning. Deleting a key renders its sealed records unreadable
 * immediately.
 *
 * Every cryptographic operation runs outside open IndexedDB transactions so browsers do
 * not auto-commit active transactions while awaiting SubtleCrypto promises.
 */

export interface WebSealKeyRecord {
  id: string;
  version: 1;
  encKey: CryptoKey;
  macKey: CryptoKey;
}

export interface SealedEnvelope {
  v: 1;
  iv: Uint8Array;
  ct: Uint8Array;
}

export type SealedJsonEnvelope = SealedEnvelope;
export type SealedBytesEnvelope = SealedEnvelope;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isWebSealAvailable(): boolean {
  return typeof crypto !== "undefined" && typeof crypto.subtle !== "undefined" && typeof crypto.getRandomValues === "function";
}

function requireSubtle(): SubtleCrypto {
  if (!isWebSealAvailable()) {
    throw new Error("WebCrypto is unavailable in this environment.");
  }
  return crypto.subtle;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return copy;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  return null;
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// Losslessly preserves IndexedDB structured-clone types (Map, Set, Date, RegExp, Uint8Array, ArrayBuffer, undefined)
// inside JSON envelopes before encryption.
function freezeStructured(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (value === undefined) return { $tc: "u" };
  if (typeof value === "number") {
    if (Object.is(value, -0)) return { $tc: "n", v: "-0" };
    if (!Number.isFinite(value)) return { $tc: "n", v: String(value) };
    return value;
  }
  if (typeof value === "bigint") return { $tc: "b", v: value.toString() };
  if (value instanceof Date) return { $tc: "d", v: value.getTime() };
  if (value instanceof RegExp) return { $tc: "r", s: value.source, f: value.flags };
  if (value instanceof Map) {
    return { $tc: "m", e: [...value.entries()].map(([k, v]) => [freezeStructured(k), freezeStructured(v)]) };
  }
  if (value instanceof Set) {
    return { $tc: "s", e: [...value.values()].map((v) => freezeStructured(v)) };
  }
  if (value instanceof Uint8Array) return { $tc: "u8", v: bytesToBase64(value) };
  if (value instanceof ArrayBuffer) return { $tc: "ab", v: bytesToBase64(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value)) {
    return { $tc: "u8", v: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
  }
  if (Array.isArray(value)) return value.map((item) => freezeStructured(item));
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record).map(([k, v]) => [k, freezeStructured(v)] as const);
  if (Object.prototype.hasOwnProperty.call(record, "$tc")) {
    return { $tc: "o", e: entries };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) out[k] = v;
  return out;
}

function thawStructured(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => thawStructured(item));
  const obj = value as Record<string, unknown>;
  if (typeof obj.$tc === "string") {
    switch (obj.$tc) {
      case "u": return undefined;
      case "n": {
        if (obj.v === "-0") return -0;
        if (obj.v === "NaN") return NaN;
        if (obj.v === "Infinity") return Infinity;
        if (obj.v === "-Infinity") return -Infinity;
        return Number(obj.v);
      }
      case "b": return BigInt(String(obj.v));
      case "d": return new Date(Number(obj.v));
      case "r": return new RegExp(String(obj.s ?? ""), String(obj.f ?? ""));
      case "m": return new Map((obj.e as [unknown, unknown][]).map(([k, v]) => [thawStructured(k), thawStructured(v)]));
      case "s": return new Set((obj.e as unknown[]).map((v) => thawStructured(v)));
      case "u8": return base64ToBytes(String(obj.v));
      case "ab": {
        const bytes = base64ToBytes(String(obj.v));
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      case "o": {
        const out: Record<string, unknown> = {};
        for (const [k, v] of obj.e as [string, unknown][]) out[k] = thawStructured(v);
        return out;
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = thawStructured(v);
  return out;
}

function isKeyRecord(value: unknown): value is WebSealKeyRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WebSealKeyRecord>;
  return candidate.version === 1
    && typeof candidate.id === "string"
    && candidate.encKey !== undefined
    && candidate.macKey !== undefined;
}

export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SealedEnvelope>;
  return candidate.v === 1 && toBytes(candidate.iv) !== null && toBytes(candidate.ct) !== null;
}

export async function sha256Hex(input: string): Promise<string> {
  const subtle = requireSubtle();
  const digest = await subtle.digest("SHA-256", encoder.encode(input));
  return toHex(digest);
}

export async function hmacHex(macKey: CryptoKey, input: string): Promise<string> {
  const subtle = requireSubtle();
  const sig = await subtle.sign("HMAC", macKey, encoder.encode(input));
  return toHex(sig);
}

export async function generateSealKeyRecord(id: string): Promise<WebSealKeyRecord> {
  const subtle = requireSubtle();
  const [encKey, macKey] = await Promise.all([
    subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]),
  ]);
  return { id, version: 1, encKey, macKey };
}

function readKeyRecord(db: IDBDatabase, storeName: string, id: string): Promise<WebSealKeyRecord | null> {
  if (!db.objectStoreNames.contains(storeName)) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(id);
    let found: WebSealKeyRecord | null = null;
    req.onsuccess = () => {
      found = isKeyRecord(req.result) ? req.result : null;
    };
    tx.oncomplete = () => resolve(found);
    tx.onerror = () => reject(tx.error ?? new Error("Failed to read local seal key"));
    tx.onabort = () => reject(tx.error ?? new Error("Aborted reading local seal key"));
  });
}

export async function loadSealKey(db: IDBDatabase, storeName: string, id: string): Promise<WebSealKeyRecord | null> {
  return readKeyRecord(db, storeName, id);
}

export async function ensureSealKey(db: IDBDatabase, storeName: string, id: string): Promise<WebSealKeyRecord> {
  const existing = await readKeyRecord(db, storeName, id);
  if (existing) return existing;
  // Generate before opening the readwrite transaction so SubtleCrypto never suspends an active tx.
  const fresh = await generateSealKeyRecord(id);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite", { durability: "strict" });
    const store = tx.objectStore(storeName);
    const check = store.get(id);
    let chosen: WebSealKeyRecord = fresh;
    check.onsuccess = () => {
      if (isKeyRecord(check.result)) {
        chosen = check.result;
        return;
      }
      store.put(fresh);
    };
    tx.oncomplete = () => resolve(chosen);
    tx.onerror = () => reject(tx.error ?? new Error("Failed to store local seal key"));
    tx.onabort = () => reject(tx.error ?? new Error("Aborted storing local seal key"));
  });
}

export function deleteSealKey(db: IDBDatabase, storeName: string, id: string): Promise<void> {
  if (!db.objectStoreNames.contains(storeName)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite", { durability: "strict" });
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed to delete local seal key"));
    tx.onabort = () => reject(tx.error ?? new Error("Aborted deleting local seal key"));
  });
}

export async function sealBytes(encKey: CryptoKey, bytes: Uint8Array, aad?: string): Promise<SealedBytesEnvelope> {
  const subtle = requireSubtle();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = toBytes(bytes);
  if (!plain) throw new Error("Invalid binary payload");
  const params: AesGcmParams = aad !== undefined
    ? { name: "AES-GCM", iv: iv as BufferSource, additionalData: encoder.encode(aad) as BufferSource }
    : { name: "AES-GCM", iv: iv as BufferSource };
  const encrypted = await subtle.encrypt(params, encKey, plain as BufferSource);
  return { v: 1, iv, ct: new Uint8Array(encrypted) };
}

export async function unsealBytes(encKey: CryptoKey, envelope: SealedBytesEnvelope, aad?: string): Promise<Uint8Array> {
  const subtle = requireSubtle();
  const iv = toBytes(envelope.iv);
  const ct = toBytes(envelope.ct);
  if (!iv || !ct || envelope.v !== 1) throw new Error("Malformed sealed payload");
  const params: AesGcmParams = aad !== undefined
    ? { name: "AES-GCM", iv: iv as BufferSource, additionalData: encoder.encode(aad) as BufferSource }
    : { name: "AES-GCM", iv: iv as BufferSource };
  const decrypted = await subtle.decrypt(params, encKey, ct as BufferSource);
  return new Uint8Array(decrypted);
}

export async function sealJsonPayload(encKey: CryptoKey, value: unknown, aad?: string): Promise<SealedJsonEnvelope> {
  const encoded = JSON.stringify(freezeStructured(value));
  return sealBytes(encKey, encoder.encode(encoded), aad);
}

export async function unsealJsonPayload<T>(encKey: CryptoKey, envelope: SealedJsonEnvelope, aad?: string): Promise<T> {
  const bytes = await unsealBytes(encKey, envelope, aad);
  return thawStructured(JSON.parse(decoder.decode(bytes))) as T;
}
