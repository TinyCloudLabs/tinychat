import type { TargetedIngestBlockedReason } from "@/lib/connectors/targetedSync";
import type { BackgroundSyncPhase, IngestSummary } from "./backgroundSyncState";

export interface BackgroundDrainConnectorRecord {
  source: string;
  phase: BackgroundSyncPhase;
  pendingCount: number | null;
  ingestBlocked: TargetedIngestBlockedReason | null;
  surfaceBlocked: boolean;
  lastIngest: IngestSummary | null;
}

export interface BackgroundDrainRecord {
  featureDark: boolean;
  connectors: BackgroundDrainConnectorRecord[];
}

let featureDark = false;
let record: BackgroundDrainRecord | null = null;
const recordListeners = new Set<() => void>();
let storeGeneration = 0;

const clearHooks = new Set<() => void>();
const removeHooks = new Set<(source: string) => void>();

export function registerDrainClearHook(onClear: () => void, onRemoveSource: (source: string) => void): () => void {
  clearHooks.add(onClear);
  removeHooks.add(onRemoveSource);
  return () => {
    clearHooks.delete(onClear);
    removeHooks.delete(onRemoveSource);
  };
}

export function setBackgroundDrainFeatureDark(next: boolean): void {
  featureDark = next;
}

export function isBackgroundDrainFeatureDark(): boolean {
  return featureDark;
}

export function readBackgroundDrainRecord(): BackgroundDrainRecord | null {
  return record;
}

export function subscribeBackgroundDrainRecord(cb: () => void): () => void {
  recordListeners.add(cb);
  return () => {
    recordListeners.delete(cb);
  };
}

export function readBackgroundDrainGeneration(): number {
  return storeGeneration;
}

function notifyRecordListeners(): void {
  for (const cb of [...recordListeners]) {
    try {
      cb();
    } catch {
      // Quiet by contract.
    }
  }
}

function sameConnectorRecord(
  a: BackgroundDrainConnectorRecord,
  b: BackgroundDrainConnectorRecord,
): boolean {
  return (
    a.source === b.source &&
    a.phase === b.phase &&
    a.pendingCount === b.pendingCount &&
    a.ingestBlocked === b.ingestBlocked &&
    a.surfaceBlocked === b.surfaceBlocked &&
    a.lastIngest === b.lastIngest
  );
}

export function commitConnectorRecords(
  entries: readonly BackgroundDrainConnectorRecord[],
  generation: number,
  mode: "replace" | "upsert",
): void {
  if (generation !== storeGeneration) return;
  const current = record;
  let next: BackgroundDrainConnectorRecord[];
  if (mode === "replace") {
    next = [...entries];
  } else {
    next = current ? [...current.connectors] : [];
    for (const entry of entries) {
      const at = next.findIndex((e) => e.source === entry.source);
      if (at === -1) next.push(entry);
      else next[at] = entry;
    }
  }
  const unchanged =
    current !== null &&
    current.featureDark === featureDark &&
    current.connectors.length === next.length &&
    next.every((entry) => {
      const held = current.connectors.find((e) => e.source === entry.source);
      return held !== undefined && sameConnectorRecord(entry, held);
    });
  if (unchanged) return;
  record = { featureDark, connectors: next };
  notifyRecordListeners();
}

export function clearBackgroundDrainRecord(): void {
  storeGeneration += 1;
  for (const hook of clearHooks) hook();
  if (record === null) return;
  record = null;
  notifyRecordListeners();
}

export function removeBackgroundDrainConnectorRecord(source: string): void {
  storeGeneration += 1;
  for (const hook of removeHooks) hook(source);
  if (record === null) return;
  const next = record.connectors.filter((entry) => entry.source !== source);
  if (next.length === record.connectors.length) return;
  record = { featureDark: record.featureDark, connectors: next };
  notifyRecordListeners();
}

export function resetBackgroundDrainRecordForTests(): void {
  storeGeneration += 1;
  featureDark = false;
  record = null;
  recordListeners.clear();
}

export function badgePendingCount(recordValue: BackgroundDrainRecord | null): number {
  if (!recordValue || recordValue.featureDark) return 0;
  let total = 0;
  for (const entry of recordValue.connectors) {
    if (entry.phase !== "enabled") continue;
    if (entry.ingestBlocked !== "secrets-locked") continue;
    if (entry.surfaceBlocked) continue;
    const pending = entry.pendingCount ?? 0;
    if (pending > 0) total += pending;
  }
  return total;
}

export function connectorsAriaLabel(count: number): string {
  if (count <= 0) return "Connectors";
  return `Connectors — ${count} ${count === 1 ? "meeting" : "meetings"} waiting`;
}

export function badgePillLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}
