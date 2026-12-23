// TEE-sealed per-owner storage and validation for TrustBot's SEP-3415 MCP Events subscriber.
// Secrets (per-watch webhook signing secrets and owner-supplied bearer tokens) stay sealed on the
// gateway volume under a domain-separated dstack HKDF key and never enter the bot sandbox.

import { createHash, hkdfSync } from "node:crypto";
import { closeSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sealKeyFromDstack } from "../dstack-key";
import { blockedAddress } from "../fetch-guard";
import { isRecord } from "../guards";
import { BOT_ID, botIdFor, OWNER_DID } from "../owner";
import { removeSealedRecord, sealedGrantStore, type GrantStore } from "../secret-store";
import { lockStateDir } from "../state-lock";
import { readableAddress } from "../web";

export const MCP_EVENTS_DIR = "mcp-events-v1";
export const MCP_EVENTS_HKDF_INFO = "tinychat-bots mcp events v1";

export const MAX_WATCHES_PER_OWNER = 16;
export const RECEIPT_CAP = 5000;
export const OWNER_RATE_PER_HOUR = 100;
export const WATCH_RATE_PER_HOUR = 20;
export const MAX_RECENT_EVENTS = 100;
export const RETENTION_MS = 30 * 24 * 60 * 60_000;
export const HOUR_MS = 60 * 60_000;
export const MAX_EVENT_PAYLOAD_BYTES = 16 * 1024;
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

export type McpEventDelivery = "poll" | "push" | "webhook";
export const DELIVERY_MODES: readonly McpEventDelivery[] = ["poll", "push", "webhook"];

export interface McpEventWatch {
  readonly id: string;
  readonly serverUrl: string;
  readonly eventName: string;
  readonly arguments: Record<string, unknown>;
  readonly delivery: McpEventDelivery;
  readonly label?: string;
  readonly createdAt: number;
  cursor: string | null;
  subscriptionId: string | null;
  /** Sealed per-watch Standard Webhooks signing secret (`whsec_...`), only when delivery === "webhook". */
  webhookSecret?: string;
  /** Sealed owner-supplied bearer token for authenticated MCP servers; never returned to the sandbox. */
  bearerToken?: string;
  /** Optional explicit webhook callback URL registered with the remote server. */
  webhookUrl?: string;
  lastEventAt: number | null;
  lastError: string | null;
}

export interface McpEventWatchPublic {
  readonly id: string;
  readonly serverUrl: string;
  readonly eventName: string;
  readonly arguments: Record<string, unknown>;
  readonly delivery: McpEventDelivery;
  readonly label?: string;
  readonly createdAt: number;
  readonly cursor: string | null;
  readonly hasAuth: boolean;
  readonly lastEventAt: number | null;
  readonly lastError: string | null;
}

export interface McpVerifiedEvent {
  readonly id: string;
  readonly watchId: string;
  readonly serverUrl: string;
  readonly eventName: string;
  readonly delivery: McpEventDelivery;
  readonly receivedAt: number;
  readonly timestamp?: string;
  readonly data: Record<string, unknown>;
}

export interface McpEventsOwnerState {
  watches: McpEventWatch[];
  /** SHA-256 fingerprint -> receivedAt ms (dedup across restarts & redeliveries). */
  receipts: Record<string, number>;
  /** Hourly admission timestamps across all watches for this owner. */
  rate: number[];
  /** Hourly admission timestamps per watch ID. */
  watchRates: Record<string, number[]>;
  /** Bounded recent verified events for owner inspection / Feed delivery. */
  events: McpVerifiedEvent[];
}

export interface McpEventsStore {
  load(): Map<string, McpEventsOwnerState>;
  save(ownerId: string, state: McpEventsOwnerState): void;
  remove(ownerId: string): void;
}

export const WATCH_ID_RE = /^[0-9a-f]{32}$/;
export const EVENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function eventFingerprint(watchId: string, eventId: string): string {
  return sha256Hex(`${watchId}\n${eventId}`);
}

export function redactWatch(watch: McpEventWatch): McpEventWatchPublic {
  return {
    id: watch.id,
    serverUrl: watch.serverUrl,
    eventName: watch.eventName,
    arguments: watch.arguments,
    delivery: watch.delivery,
    ...(watch.label === undefined ? {} : { label: watch.label }),
    createdAt: watch.createdAt,
    cursor: watch.cursor,
    hasAuth: typeof watch.bearerToken === "string" && watch.bearerToken.length > 0,
    lastEventAt: watch.lastEventAt,
    lastError: watch.lastError,
  };
}

/**
 * Validates an MCP server URL for SEP-3415 subscriptions.
 * Requires HTTPS and a public multi-label hostname (refusing credentials, private/loopback IPs,
 * and non-standard ports), unless the exact origin appears in `trustedOrigins` (tests/local only).
 */
export function validateServerUrl(raw: unknown, trustedOrigins?: readonly string[]): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (trustedOrigins?.includes(parsed.origin)) {
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  }
  if (parsed.protocol !== "https:") return null;
  const checked = readableAddress(trimmed);
  if (!checked) return null;
  const host = checked.hostname.replace(/^\[|\]$/g, "");
  // readableAddress already rejects bare IPv4/IPv6 literals; double-check in case a literal slipped through.
  if (!blockedAddress(host)) return null; // blockedAddress returns true for non-IPs (hostnames), false for public IPs
  return checked;
}

export function emptyOwnerState(): McpEventsOwnerState {
  return { watches: [], receipts: {}, rate: [], watchRates: {}, events: [] };
}

function validWatch(value: unknown): value is McpEventWatch {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || !WATCH_ID_RE.test(value.id)) return false;
  if (typeof value.serverUrl !== "string" || value.serverUrl.length === 0 || value.serverUrl.length > 2048) return false;
  if (typeof value.eventName !== "string" || !EVENT_NAME_RE.test(value.eventName)) return false;
  if (!isRecord(value.arguments)) return false;
  if (!DELIVERY_MODES.includes(value.delivery as McpEventDelivery)) return false;
  if (value.label !== undefined && (typeof value.label !== "string" || value.label.length > 120)) return false;
  if (typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt) || value.createdAt <= 0) return false;
  if (value.cursor !== null && typeof value.cursor !== "string") return false;
  if (value.subscriptionId !== null && typeof value.subscriptionId !== "string") return false;
  if (value.webhookSecret !== undefined && typeof value.webhookSecret !== "string") return false;
  if (value.bearerToken !== undefined && typeof value.bearerToken !== "string") return false;
  if (value.webhookUrl !== undefined && typeof value.webhookUrl !== "string") return false;
  if (value.lastEventAt !== null && (typeof value.lastEventAt !== "number" || !Number.isSafeInteger(value.lastEventAt))) return false;
  if (value.lastError !== null && typeof value.lastError !== "string") return false;
  return true;
}

function validEvent(value: unknown): value is McpVerifiedEvent {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.length === 0 || value.id.length > 256) return false;
  if (typeof value.watchId !== "string" || !WATCH_ID_RE.test(value.watchId)) return false;
  if (typeof value.serverUrl !== "string" || value.serverUrl.length === 0) return false;
  if (typeof value.eventName !== "string" || !EVENT_NAME_RE.test(value.eventName)) return false;
  if (!DELIVERY_MODES.includes(value.delivery as McpEventDelivery)) return false;
  if (typeof value.receivedAt !== "number" || !Number.isSafeInteger(value.receivedAt) || value.receivedAt <= 0) return false;
  if (value.timestamp !== undefined && typeof value.timestamp !== "string") return false;
  if (!isRecord(value.data)) return false;
  return true;
}

function validOwnerState(value: unknown): value is McpEventsOwnerState {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.watches) || value.watches.length > MAX_WATCHES_PER_OWNER || !value.watches.every(validWatch)) return false;
  if (!isRecord(value.receipts)) return false;
  const receiptEntries = Object.entries(value.receipts);
  if (receiptEntries.length > RECEIPT_CAP) return false;
  if (!receiptEntries.every(([k, v]) => /^[0-9a-f]{64}$/.test(k) && typeof v === "number" && Number.isSafeInteger(v) && v > 0)) return false;
  if (!Array.isArray(value.rate) || value.rate.length > OWNER_RATE_PER_HOUR || !value.rate.every(t => typeof t === "number" && Number.isSafeInteger(t) && t > 0)) return false;
  if (!isRecord(value.watchRates)) return false;
  for (const [id, times] of Object.entries(value.watchRates)) {
    if (!WATCH_ID_RE.test(id) || !Array.isArray(times) || times.length > WATCH_RATE_PER_HOUR) return false;
    if (!times.every(t => typeof t === "number" && Number.isSafeInteger(t) && t > 0)) return false;
  }
  if (!Array.isArray(value.events) || value.events.length > MAX_RECENT_EVENTS || !value.events.every(validEvent)) return false;
  return true;
}

export function createSealedMcpEventsStore(dir: string, key: Uint8Array, base?: GrantStore): McpEventsStore {
  const sealed = base ?? sealedGrantStore(dir, key);
  return {
    load() {
      const entries = sealed.load();
      const diskCount = existsSync(dir)
        ? readdirSync(dir).filter(name => name.endsWith(".json") && BOT_ID.test(name.slice(0, -5))).length
        : 0;
      if (diskCount !== entries.length) throw new Error("mcp_events_state_invalid");
      const states = new Map<string, McpEventsOwnerState>();
      for (const entry of entries) {
        if (entry.id !== entry.botId || !isRecord(entry.record) || entry.record.v !== 1 || !validOwnerState(entry.record.state)) {
          throw new Error("mcp_events_state_invalid");
        }
        states.set(entry.botId, entry.record.state);
      }
      return states;
    },
    save(ownerId, state) {
      if (state.watches.length === 0 && Object.keys(state.receipts).length === 0 && state.events.length === 0) {
        sealed.remove(ownerId);
      } else {
        sealed.save(ownerId, ownerId, { v: 1, state });
      }
    },
    remove(ownerId) {
      sealed.remove(ownerId);
    },
  };
}

export async function deriveMcpEventsKey(sealKey: () => Promise<Uint8Array> = sealKeyFromDstack): Promise<Uint8Array> {
  const material = await sealKey();
  try {
    return new Uint8Array(hkdfSync("sha256", material, "", MCP_EVENTS_HKDF_INFO, 32));
  } finally {
    material.fill(0);
  }
}

export function mcpEventsDir(root: string): string {
  return join(root, MCP_EVENTS_DIR);
}

/**
 * Account deletion when the MCP Events runtime is not running or dstack is offline.
 * Acquires the directory lock and removes the owner's sealed file safely.
 */
export function eraseMcpEventsFiles(root: string, owner: string): void {
  const lower = owner.toLowerCase();
  if (!OWNER_DID.test(lower)) throw new Error("invalid MCP events owner");
  const dir = mcpEventsDir(root);
  if (!existsSync(dir)) return;
  const lock = lockStateDir(dir, "mcp_events_locked");
  try {
    removeSealedRecord(dir, botIdFor(lower));
  } finally {
    closeSync(lock);
  }
}
