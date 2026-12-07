import type { EraseKv } from "./erase-store.js";

/**
 * Where the backend keeps the ids of each owner's agent grants, in its own space. The folder sits under the
 * `delegations/` entry the backend's manifest already holds, so it adds no permission. An id is public (it names a
 * delegation on the node, it does not grant anything) and is returned only to the owner it belongs to, so the owner
 * can revoke those exact grants with their own signature.
 */
export const AGENT_GRANT_KEY_PREFIX = "delegations/agent-grant/";

export interface AgentGrantEntry {
  cid: string;
  /** Unix ms. */
  expiresAt: number;
}

export interface AgentGrantRecord {
  v: 1;
  grants: AgentGrantEntry[];
  /** Unix ms. */
  storedAt: number;
}

function parseEntry(raw: unknown): AgentGrantEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  return typeof value.cid === "string" && value.cid.length > 0 && typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt)
    ? { cid: value.cid, expiresAt: value.expiresAt }
    : null;
}

function parseRecord(raw: unknown): AgentGrantEntry[] {
  if (typeof raw !== "object" || raw === null) return [];
  const value = raw as Record<string, unknown>;
  if (value.v !== 1 || !Array.isArray(value.grants)) return [];
  return value.grants.flatMap(entry => parseEntry(entry) ?? []);
}

/**
 * One row per owner holding every grant id whose grant has not ended. A new id is added next to the earlier ones, never in
 * place of them: each of those grants is still live on the node until it ends or the owner revokes it.
 */
export class AgentGrantStore {
  private readonly now: () => number;

  constructor(private readonly kv: Pick<EraseKv, "get" | "put">, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  static rowFor(address: string): string {
    return `${AGENT_GRANT_KEY_PREFIX}${address.toLowerCase()}`;
  }

  private async live(address: string): Promise<AgentGrantEntry[]> {
    const now = this.now();
    return parseRecord(await this.kv.get(AgentGrantStore.rowFor(address))).filter(entry => entry.expiresAt > now);
  }

  // Each change reads the row and writes it back: changes to one owner's row run one after another, so a removal cannot
  // overwrite an addition made while it was reading.
  private readonly changing = new Map<string, Promise<unknown>>();

  private change<T>(address: string, run: () => Promise<T>): Promise<T> {
    const row = AgentGrantStore.rowFor(address);
    const result = (this.changing.get(row) ?? Promise.resolve()).then(run, run);
    const tail = result.catch(() => undefined);
    this.changing.set(row, tail);
    void tail.then(() => { if (this.changing.get(row) === tail) this.changing.delete(row); });
    return result;
  }

  /** Adds `cid` to the owner's row (an id already in it keeps one entry) and drops the entries whose grant has ended. */
  add(address: string, cid: string, expiresAt: number): Promise<void> {
    return this.change(address, async () => {
      const kept = (await this.live(address)).filter(entry => entry.cid !== cid);
      await this.kv.put(AgentGrantStore.rowFor(address), { v: 1, grants: [...kept, { cid, expiresAt }], storedAt: this.now() } satisfies AgentGrantRecord);
    });
  }

  /**
   * Takes `cids` out of the owner's row, and nothing else: the owner's other ids stay, and no other owner's row is read. An
   * id the row does not hold is ignored, so the same call can be made again. The row is written back with the rest.
   */
  remove(address: string, cids: readonly string[]): Promise<void> {
    return this.change(address, async () => {
      const kept = (await this.live(address)).filter(entry => !cids.includes(entry.cid));
      await this.kv.put(AgentGrantStore.rowFor(address), { v: 1, grants: kept, storedAt: this.now() } satisfies AgentGrantRecord);
    });
  }

  /** The ids of the owner's grants that have not ended: empty when none is stored or the row cannot be read as one. */
  async current(address: string): Promise<string[]> {
    return (await this.live(address)).map(entry => entry.cid);
  }
}
