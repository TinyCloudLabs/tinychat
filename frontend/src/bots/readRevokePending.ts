// A read grant the owner turned off whose revoke at the node did not finish: kept on this device, per account, until the
// node confirms it or the grant ends. The id is not a secret; it only names the grant to revoke.
const PREFIX = "xyz.tinycloud.tinychat:read-revoke-pending:";
const MAX_PENDING = 8;
const CID_SHAPE = /^[A-Za-z0-9]{8,128}$/;

export interface PendingReadRevoke { cid: string; expiresAt: number }

function storage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}

const keyFor = (address: string) => `${PREFIX}${address.toLowerCase()}`;

function load(store: Storage, address: string): PendingReadRevoke[] {
  let parsed: unknown;
  try { parsed = JSON.parse(store.getItem(keyFor(address)) ?? "[]"); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is PendingReadRevoke =>
    typeof entry === "object" && entry !== null
    && typeof entry.cid === "string" && CID_SHAPE.test(entry.cid)
    && typeof entry.expiresAt === "number" && Number.isFinite(entry.expiresAt));
}

function save(store: Storage, address: string, entries: PendingReadRevoke[]): boolean {
  try {
    if (entries.length === 0) store.removeItem(keyFor(address));
    else store.setItem(keyFor(address), JSON.stringify(entries.slice(-MAX_PENDING)));
    return true;
  } catch {
    // Storage full or blocked: the grant then ends at its date.
    return false;
  }
}

/** Keeps `cid` for a later revoke until `expiresAt` (ms). False when it could not be kept. */
export function rememberPendingReadRevoke(address: string | null | undefined, cid: string, expiresAt: number): boolean {
  const store = storage();
  if (!store || !address || !CID_SHAPE.test(cid) || !Number.isFinite(expiresAt)) return false;
  const others = load(store, address).filter(entry => entry.cid !== cid);
  return save(store, address, [...others, { cid, expiresAt }]);
}

/** The grants still waiting for a revoke; ones that have ended are dropped. */
export function pendingReadRevokes(address: string | null | undefined, now = Date.now()): PendingReadRevoke[] {
  const store = storage();
  if (!store || !address) return [];
  const all = load(store, address);
  const live = all.filter(entry => entry.expiresAt > now);
  if (live.length !== all.length) save(store, address, live);
  return live;
}

/** Drops `cid` once the node has confirmed its revoke. */
export function forgetPendingReadRevoke(address: string | null | undefined, cid: string): void {
  const store = storage();
  if (!store || !address) return;
  const all = load(store, address);
  const rest = all.filter(entry => entry.cid !== cid);
  if (rest.length !== all.length) save(store, address, rest);
}
