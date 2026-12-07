import type { EraseKv } from "./erase-store.js";

/**
 * Where the backend keeps the id of each owner's accepted agent grant, in its own space. The folder sits under the
 * `delegations/` entry the backend's manifest already holds, so it adds no permission. The id is public (it names a
 * delegation on the node, it does not grant anything) and is returned only to the owner it belongs to, so the owner
 * can revoke that exact grant with their own signature.
 */
export const AGENT_GRANT_KEY_PREFIX = "delegations/agent-grant/";

export interface AgentGrantRecord {
  v: 1;
  cid: string;
  /** Unix ms. */
  expiresAt: number;
  /** Unix ms. */
  storedAt: number;
}

function parseRecord(raw: unknown): AgentGrantRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  return value.v === 1 && typeof value.cid === "string" && value.cid.length > 0 &&
    typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) &&
    typeof value.storedAt === "number" && Number.isFinite(value.storedAt)
    ? { v: 1, cid: value.cid, expiresAt: value.expiresAt, storedAt: value.storedAt }
    : null;
}

/** One row per owner. A later accepted grant replaces the earlier one. */
export class AgentGrantStore {
  private readonly now: () => number;

  constructor(private readonly kv: Pick<EraseKv, "get" | "put">, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  static rowFor(address: string): string {
    return `${AGENT_GRANT_KEY_PREFIX}${address.toLowerCase()}`;
  }

  async put(address: string, cid: string, expiresAt: number): Promise<void> {
    await this.kv.put(AgentGrantStore.rowFor(address), { v: 1, cid, expiresAt, storedAt: this.now() } satisfies AgentGrantRecord);
  }

  /** The stored grant id, or null when none is stored, the row cannot be read as one, or the grant has ended. */
  async current(address: string): Promise<{ cid: string; expiresAt: number } | null> {
    const record = parseRecord(await this.kv.get(AgentGrantStore.rowFor(address)));
    return record && record.expiresAt > this.now() ? { cid: record.cid, expiresAt: record.expiresAt } : null;
  }
}
