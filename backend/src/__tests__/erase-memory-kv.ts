import type { EraseKv } from "../services/erase-store.js";

/** An in-memory `EraseKv` for the account-erase tests. Values round-trip through JSON, like the node's. */
export class MemoryEraseKv implements EraseKv {
  readonly rows = new Map<string, string>();
  readonly deleted: string[] = [];
  readonly listed: string[] = [];
  /** Make a call throw: return true for the call that must fail. */
  failList: (prefix: string) => boolean = () => false;
  failDelete: (key: string) => boolean = () => false;

  async get(key: string): Promise<unknown | null> {
    const raw = this.rows.get(key);
    if (raw === undefined) return null;
    // Like the node's: a value that is not JSON comes back as its text.
    try { return JSON.parse(raw); } catch { return raw; }
  }

  async put(key: string, value: unknown): Promise<void> {
    this.rows.set(key, JSON.stringify(value));
  }

  async delete(key: string): Promise<void> {
    if (this.failDelete(key)) throw new Error("delete_failed");
    this.deleted.push(key);
    this.rows.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    this.listed.push(prefix);
    if (this.failList(prefix)) throw new Error("list_failed");
    return [...this.rows.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  /** Every stored key that contains `needle`. */
  keysWith(needle: string): string[] {
    return [...this.rows.keys()].filter((key) => key.includes(needle));
  }
}
