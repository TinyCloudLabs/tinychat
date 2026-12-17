import { registerPlugin } from "@capacitor/core";
import { invoke } from "@tauri-apps/api/core";
import { appPlatform } from "../platform";
import { request, transact } from "../voiceNotes/web/idb";

const NAME = "one.voiceprint.renewal.v1";
const platform = appPlatform();
const phone = registerPlugin<{
  read(): Promise<{ value: string | null }>;
  write(options: { value: string }): Promise<void>;
  clear(): Promise<void>;
}>("VoiceprintRenewal");

// The lock spans read, provider rotation and durable commit. Never hold an IDB
// transaction over a network or crypto await (WebKit may auto-commit it).
let tail = Promise.resolve();
export async function withVaultLock<T>(work: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks?.request) return await navigator.locks.request(NAME, work);
  if (platform === "web") throw new Error("Web Locks unavailable");
  // Older phone WebViews have one application JS runtime.
  const result = tail.then(work);
  tail = result.then(() => undefined, () => undefined);
  return result;
}

interface Sealed {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

async function slot<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  // ES2022 WebViews lack Promise.withResolvers.
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("vault");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await transact(db, ["vault"], mode, tx => request(operation(tx.objectStore("vault"))));
  } finally {
    db.close();
  }
}

// First-party structured-cloned, non-exportable key. Same-origin code is
// trusted; like native bridge access this is not protection against XSS.
export async function readVault(): Promise<string | null> {
  if (platform === "tauri") return invoke("voiceprint_renewal_read");
  if (platform !== "web") return (await phone.read()).value;
  const sealed = await slot<Sealed | undefined>("readonly", store => store.get(0));
  if (!sealed) return null;
  if (sealed.key.extractable !== false) throw new Error("Unprotected key");
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv }, sealed.key, sealed.ciphertext);
  return new TextDecoder().decode(bytes);
}

export async function writeVault(value: string): Promise<void> {
  if (platform === "tauri") return invoke("voiceprint_renewal_write", { value });
  if (platform !== "web") return phone.write({ value });
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  await slot("readwrite", store => store.put({ key, iv, ciphertext }, 0));
}

export async function clearVault(): Promise<void> {
  if (platform === "tauri") return invoke("voiceprint_renewal_clear");
  if (platform !== "web") return phone.clear();
  await slot("readwrite", store => store.clear());
}
