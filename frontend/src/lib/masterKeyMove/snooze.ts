// TC-4549: what this device remembers about the older-connector-keys card, per owner. "Not now" and a declined approval
// snooze the card for a week; a finished move writes `doneAt`. Both live in localStorage, keyed by the owner's did:pkh
// (lowercased, so case variants of one owner share a record), so another owner on this device is never affected and
// another device asks for itself.
//
// The stored connector headers decide what is on the whole network (lib/connectors/legacyKeyReseal.ts), so `doneAt`
// never hides the card from a probe that still finds an older key: it is cleared then. A snooze is the owner's own
// choice, not a claim about the data, and holds until it ends.

/** How long "Not now" and a declined approval hide the card. The card's declined line names it, so both read this. */
export const MASTER_MOVE_SNOOZE_DAYS = 7;
const MASTER_MOVE_SNOOZE_MS = MASTER_MOVE_SNOOZE_DAYS * 24 * 60 * 60 * 1000;

/** The stored record: ISO times. */
export interface MasterMoveMark {
  doneAt?: string;
  snoozedUntil?: string;
}

export interface MasterMoveStore {
  read(did: string): MasterMoveMark;
  /** Hide the card for MASTER_MOVE_SNOOZE_DAYS from `now`. */
  snooze(did: string): void;
  /** The move finished: nothing was left on the whole network. */
  markDone(did: string): void;
  /** A probe found an older key after a `doneAt`: the mark was stale. */
  clearDone(did: string): void;
  isSnoozed(did: string): boolean;
}

const storeKey = (did: string) => `tcw.tc4549.master-key-nudge.${did.toLowerCase()}`;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function validTime(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

/**
 * Backed by localStorage. Storage that cannot be read means "no mark": the card shows rather than hiding for good.
 * Storage that cannot be written keeps the mark in memory for this page load, so a refused write never brings the card
 * back in the same load.
 */
export function createMasterMoveStore(
  storage: () => StorageLike | undefined = defaultStorage,
  now: () => number = Date.now,
): MasterMoveStore {
  const here = new Map<string, MasterMoveMark>();
  const write = (did: string, mark: MasterMoveMark) => {
    here.set(did.toLowerCase(), mark);
    try { storage()?.setItem(storeKey(did), JSON.stringify(mark)); } catch { /* Kept in memory for this load. */ }
  };
  const read = (did: string): MasterMoveMark => {
    const remembered = here.get(did.toLowerCase());
    if (remembered) return remembered;
    let stored: MasterMoveMark;
    try {
      const raw = storage()?.getItem(storeKey(did));
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { doneAt?: unknown; snoozedUntil?: unknown } | null;
      const doneAt = validTime(parsed?.doneAt);
      const snoozedUntil = validTime(parsed?.snoozedUntil);
      stored = { ...(doneAt ? { doneAt } : {}), ...(snoozedUntil ? { snoozedUntil } : {}) };
    } catch {
      return {};
    }
    // A stored snooze is never longer than one snooze from now (a hand-edited or clock-skewed value): cap it once, on read,
    // and keep the capped value, so it still ends within MASTER_MOVE_SNOOZE_DAYS of this read.
    const longest = now() + MASTER_MOVE_SNOOZE_MS;
    if (stored.snoozedUntil !== undefined && Date.parse(stored.snoozedUntil) > longest) {
      stored = { ...stored, snoozedUntil: new Date(longest).toISOString() };
      write(did, stored);
    }
    return stored;
  };
  return {
    read,
    snooze: (did) => write(did, { ...read(did), snoozedUntil: new Date(now() + MASTER_MOVE_SNOOZE_MS).toISOString() }),
    markDone: (did) => write(did, { ...read(did), doneAt: new Date(now()).toISOString() }),
    clearDone: (did) => {
      const { snoozedUntil } = read(did);
      write(did, snoozedUntil ? { snoozedUntil } : {});
    },
    isSnoozed: (did) => {
      const until = read(did).snoozedUntil;
      return until !== undefined && Date.parse(until) > now();
    },
  };
}

function defaultStorage(): StorageLike | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export const masterMoveStore: MasterMoveStore = createMasterMoveStore();
