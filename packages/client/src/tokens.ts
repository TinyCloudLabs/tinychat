// ── Types ────────────────────────────────────────────────────────────

export interface StoredSession {
  token: string;
  expiresAt: number; // Unix timestamp in ms
  address?: string; // Which user this session belongs to
}

/**
 * Async durable secret store for the backend session bearer (e.g. Android Keystore, TC-4554).
 * Implementations must throw on transient unavailability (so callers preserve state and retry)
 * and return `null` when the entry is definitively absent or corrupt.
 */
export interface SessionBackingStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export type SessionHydrateResult = "ready" | "unavailable";

export interface SessionStoreOptions {
  backingStore?: SessionBackingStore;
}

export const DEFAULT_SESSION_STORAGE_KEY = "tinycloud:app-session";

function parseStoredSession(raw: string): StoredSession | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { token, expiresAt, address } = parsed as Record<string, unknown>;
    if (typeof token !== "string" || token.length === 0) return null;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
    if (address !== undefined && typeof address !== "string") return null;
    return address !== undefined ? { token, expiresAt, address } : { token, expiresAt };
  } catch {
    return null;
  }
}

// ── Session Store ───────────────────────────────────────────────────

/**
 * In-memory session token store with pluggable persistence.
 * Framework-agnostic: keeps `getToken()` synchronous for all callers while supporting
 * async native secure stores (e.g. Android Keystore) via boot-time `hydrate()`.
 *
 * No refresh logic — when expired, user re-signs SIWE.
 */
export class SessionStore {
  private session: StoredSession | null = null;
  private storageKey: string;
  private backingStore: SessionBackingStore | null;
  private hydrated: boolean;
  private hydratePromise: Promise<SessionHydrateResult> | null = null;
  private writeVersion = 0;
  private persistQueue: Promise<void> = Promise.resolve();

  /** Buffer before actual expiry (30 seconds). */
  private static readonly EXPIRY_BUFFER_MS = 30_000;

  constructor(storageKey = DEFAULT_SESSION_STORAGE_KEY, options?: SessionStoreOptions) {
    this.storageKey = storageKey;
    this.backingStore = options?.backingStore ?? null;
    this.hydrated = this.backingStore === null;
    if (!this.backingStore) {
      this._loadFromStorage();
    }
  }

  /** Whether initial load/migration from the backing store has settled. Always true for localStorage mode. */
  isHydrated(): boolean {
    return this.hydrated;
  }

  /**
   * Load the persisted session from the configured async backing store, migrating any legacy
   * `localStorage` copy once (write -> read-back verify -> delete legacy).
   *
   * Returns `"unavailable"` on transient secure-store errors without clearing credentials or
   * falling back to `localStorage`; callers may retry on the next attempt.
   */
  hydrate(): Promise<SessionHydrateResult> {
    if (!this.backingStore || this.hydrated) {
      return Promise.resolve("ready");
    }
    if (!this.hydratePromise) {
      const pending = this._hydrateFromBackingStore(this.backingStore).finally(() => {
        if (this.hydratePromise === pending && !this.hydrated) {
          this.hydratePromise = null;
        }
      });
      this.hydratePromise = pending;
    }
    return this.hydratePromise;
  }

  /** Resolves once all queued async backing-store writes and removals have settled. */
  whenPersisted(): Promise<void> {
    return this.persistQueue;
  }

  /**
   * Store a session token.
   * `expiresIn` is in seconds (as returned by the backend verify endpoint).
   */
  setSession(token: string, expiresIn: number, address?: string): void {
    this.writeVersion++;
    this.hydrated = true;
    this.session = {
      token,
      expiresAt: Date.now() + expiresIn * 1000,
      address,
    };
    if (this.backingStore) {
      const store = this.backingStore;
      const serialized = JSON.stringify(this.session);
      this._removeFromStorage();
      this._enqueuePersist(() => store.set(this.storageKey, serialized));
    } else {
      this._saveToStorage();
    }
  }

  /** Get the current session token, or null if not set. */
  getToken(): string | null {
    return this.session?.token ?? null;
  }

  /** Check whether a session has been set. */
  hasSession(): boolean {
    return this.session !== null;
  }

  /**
   * Returns true if the session token is expired or about to expire
   * (within EXPIRY_BUFFER_MS).
   */
  isExpired(): boolean {
    if (!this.session) return true;
    return Date.now() >= this.session.expiresAt - SessionStore.EXPIRY_BUFFER_MS;
  }

  /** Get the address associated with the stored session. */
  getAddress(): string | null {
    return this.session?.address ?? null;
  }

  /** Clear the stored session (e.g., on sign-out). */
  clear(): void {
    this.writeVersion++;
    this.hydrated = true;
    this.session = null;
    this._removeFromStorage();
    if (this.backingStore) {
      const store = this.backingStore;
      this._enqueuePersist(() => store.remove(this.storageKey));
    }
  }

  private _enqueuePersist(op: () => Promise<void>): void {
    this.persistQueue = this.persistQueue.then(op, op).catch(() => {
      // Backing store write failed; in-memory session stays active for this process lifetime.
    });
  }

  private async _hydrateFromBackingStore(store: SessionBackingStore): Promise<SessionHydrateResult> {
    const startVersion = this.writeVersion;
    let raw: string | null;
    try {
      raw = await store.get(this.storageKey);
    } catch {
      return "unavailable";
    }
    if (this.writeVersion !== startVersion) {
      this.hydrated = true;
      return "ready";
    }

    if (raw !== null) {
      const parsed = parseStoredSession(raw);
      if (parsed && parsed.expiresAt > Date.now()) {
        this.session = parsed;
      } else {
        this._enqueuePersist(() => store.remove(this.storageKey));
      }
      // Secure store is authoritative; clear any stale legacy plaintext copy.
      this._removeFromStorage();
      this.hydrated = true;
      return "ready";
    }

    // One-time migration from legacy localStorage: write -> read-back verify -> delete legacy.
    const legacyRaw = this._readRawFromStorage();
    if (legacyRaw === null) {
      this.hydrated = true;
      return "ready";
    }

    const legacy = parseStoredSession(legacyRaw);
    if (!legacy || legacy.expiresAt <= Date.now()) {
      this._removeFromStorage();
      this.hydrated = true;
      return "ready";
    }

    const serialized = JSON.stringify(legacy);
    try {
      await store.set(this.storageKey, serialized);
      const verified = await store.get(this.storageKey);
      if (verified !== serialized) {
        return "unavailable";
      }
    } catch {
      return "unavailable";
    }

    if (this.writeVersion !== startVersion) {
      this.hydrated = true;
      return "ready";
    }

    this.session = legacy;
    this._removeFromStorage();
    this.hydrated = true;
    return "ready";
  }

  private _readRawFromStorage(): string | null {
    try {
      return localStorage.getItem(this.storageKey);
    } catch {
      return null;
    }
  }

  /** Persist session to localStorage. */
  private _saveToStorage(): void {
    try {
      if (this.session) {
        localStorage.setItem(this.storageKey, JSON.stringify(this.session));
      }
    } catch {
      // localStorage unavailable (SSR, private browsing, etc.)
    }
  }

  /** Load session from localStorage on construction. */
  private _loadFromStorage(): void {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (raw) {
        const parsed = parseStoredSession(raw);
        // Only restore if valid and not already expired
        if (parsed && parsed.expiresAt > Date.now()) {
          this.session = parsed;
        } else {
          localStorage.removeItem(this.storageKey);
        }
      }
    } catch {
      // localStorage unavailable or corrupt data
    }
  }

  /** Remove session from localStorage. */
  private _removeFromStorage(): void {
    try {
      localStorage.removeItem(this.storageKey);
    } catch {
      // localStorage unavailable
    }
  }
}
