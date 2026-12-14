// Read-only Apple Health foreground sync (app open, foreground resume, and manual refresh).
//
// Syncs lazily into `:health` (`health/v1`) when enabled for the active owner. Automatic foreground
// syncs throttle to at most once every 5 minutes, coalesce concurrently via single-flight promises,
// and never trigger unprompted OpenKey sheets when storage/encryption permissions are absent.

import type { StepUpConnect } from "../../apps/stepUp";
import { subscribeToForeground } from "../foreground";
import {
  ensureHealthSpaceAuthorized,
  hasHealthSpaceWritePermissions,
  type HealthAccessClient,
} from "./healthAccess";
import { saveHealthDailySummaries, type HealthSaveOutcome } from "./healthStore";
import {
  HEALTH_DATA_TYPES,
  Health,
  nativeHealthAvailable,
  readHealthDailySummaries,
  type HealthPlugin,
} from "./nativeHealth";

export const HEALTH_AUTO_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;
const HEALTH_SYNC_ENABLED_PREFIX = "tinycloud:health:sync-enabled:v1:";

export type HealthSyncPlugin = Pick<
  HealthPlugin,
  "availability" | "authorizationStatus" | "requestAuthorization" | "readDailySummaries"
>;

export interface HealthSyncSnapshot {
  enabled: boolean;
  syncing: boolean;
  lastSyncedAt: number | null;
  lastOutcome: HealthSaveOutcome | null;
  lastError: string | null;
}

export type HealthSyncAttemptResult =
  | { status: "synced"; outcome: HealthSaveOutcome; skippedDays: number }
  | { status: "skipped"; reason: "unavailable" | "unauthenticated" | "disabled" | "throttled" | "permission_required" }
  | { status: "error"; error: string };

interface OwnerRuntimeState {
  syncing: boolean;
  lastSyncedAt: number | null;
  lastOutcome: HealthSaveOutcome | null;
  lastError: string | null;
}

const runtimeByOwner = new Map<string, OwnerRuntimeState>();
const inFlightAuto = new Map<string, Promise<HealthSyncAttemptResult>>();
const inFlightForced = new Map<string, Promise<HealthSyncAttemptResult>>();
const listeners = new Set<() => void>();
let runtimeEpoch = 0;

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // keep subscriber fanout resilient
    }
  }
}

function ownerKey(address: string): string {
  return address.toLowerCase();
}

function enabledStorageKey(address: string): string {
  return `${HEALTH_SYNC_ENABLED_PREFIX}${ownerKey(address)}`;
}

export function isHealthSyncEnabled(address: string | null | undefined): boolean {
  if (!address || typeof window === "undefined" || !window.localStorage) return false;
  try {
    return window.localStorage.getItem(enabledStorageKey(address)) === "true";
  } catch {
    return false;
  }
}

export function setHealthSyncEnabled(address: string, enabled: boolean): void {
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      if (enabled) window.localStorage.setItem(enabledStorageKey(address), "true");
      else window.localStorage.removeItem(enabledStorageKey(address));
    } catch {
      // ignore storage quota failures
    }
  }
  const key = ownerKey(address);
  if (!enabled) {
    const cur = runtimeByOwner.get(key);
    if (cur) runtimeByOwner.set(key, { ...cur, lastError: null });
  }
  notify();
}

function ensureRuntime(address: string): OwnerRuntimeState {
  const key = ownerKey(address);
  let state = runtimeByOwner.get(key);
  if (!state) {
    state = { syncing: false, lastSyncedAt: null, lastOutcome: null, lastError: null };
    runtimeByOwner.set(key, state);
  }
  return state;
}

export function getHealthSyncSnapshot(address: string | null | undefined): HealthSyncSnapshot {
  if (!address) {
    return { enabled: false, syncing: false, lastSyncedAt: null, lastOutcome: null, lastError: null };
  }
  const rt = runtimeByOwner.get(ownerKey(address));
  return {
    enabled: isHealthSyncEnabled(address),
    syncing: rt?.syncing ?? false,
    lastSyncedAt: rt?.lastSyncedAt ?? null,
    lastOutcome: rt?.lastOutcome ?? null,
    lastError: rt?.lastError ?? null,
  };
}

export function subscribeHealthSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Clears transient in-memory sync status on sign-out while preserving user preferences. */
export function clearHealthSyncRuntimeState(): void {
  runtimeEpoch += 1;
  runtimeByOwner.clear();
  inFlightAuto.clear();
  inFlightForced.clear();
  notify();
}

export interface SyncAppleHealthOptions {
  interactive?: boolean;
  force?: boolean;
  days?: number;
  now?: () => number;
  plugin?: HealthSyncPlugin;
  connect?: StepUpConnect;
}

async function runSync(
  tcw: HealthAccessClient,
  address: string,
  plugin: HealthSyncPlugin,
  options: SyncAppleHealthOptions,
): Promise<HealthSyncAttemptResult> {
  const now = options.now ?? Date.now;
  const startEpoch = runtimeEpoch;
  const rt = ensureRuntime(address);
  rt.syncing = true;
  rt.lastError = null;
  notify();

  const updateRuntime = (patch: Partial<OwnerRuntimeState>) => {
    if (startEpoch !== runtimeEpoch) return;
    Object.assign(rt, patch);
  };

  try {
    const availability = await plugin.availability();
    if (availability.status !== "available" || !availability.permissionsDeclared) {
      const msg = availability.status === "available"
        ? "This build is missing Apple Health permissions."
        : "Apple Health is unavailable on this device.";
      if (!options.interactive) {
        return { status: "skipped", reason: "unavailable" };
      }
      updateRuntime({ lastError: msg });
      return { status: "error", error: msg };
    }

    if (!options.interactive && !hasHealthSpaceWritePermissions(tcw)) {
      return { status: "skipped", reason: "permission_required" };
    }

    const auth = await ensureHealthSpaceAuthorized(tcw, {
      interactive: Boolean(options.interactive),
      connect: options.connect,
    });
    if (!auth.ok) {
      if (!options.interactive && auth.error.code === "HEALTH_PERMISSION_REQUIRED") {
        return { status: "skipped", reason: "permission_required" };
      }
      updateRuntime({ lastError: auth.error.message });
      return { status: "error", error: auth.error.message };
    }

    if (options.interactive) {
      const status = await plugin.authorizationStatus({ types: [...HEALTH_DATA_TYPES] });
      const needsPrompt = HEALTH_DATA_TYPES.some((type) => status.types[type] === "not_determined");
      if (needsPrompt) {
        await plugin.requestAuthorization({ types: [...HEALTH_DATA_TYPES] });
      }
    }

    const summaries = await readHealthDailySummaries({ days: options.days ?? 7, types: [...HEALTH_DATA_TYPES] }, plugin);
    const saved = await saveHealthDailySummaries(tcw, summaries);
    if (!saved.ok) {
      updateRuntime({ lastError: saved.error.message });
      return { status: "error", error: saved.error.message };
    }

    updateRuntime({ lastSyncedAt: now(), lastOutcome: saved.data, lastError: null });
    return { status: "synced", outcome: saved.data, skippedDays: saved.data.skipped };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    updateRuntime({ lastError: message });
    return { status: "error", error: message };
  } finally {
    updateRuntime({ syncing: false });
    notify();
  }
}

export async function syncAppleHealthNow(
  tcw: HealthAccessClient,
  options: SyncAppleHealthOptions = {},
): Promise<HealthSyncAttemptResult> {
  const session = tcw.session?.();
  if (!session?.address) {
    return { status: "skipped", reason: "unauthenticated" };
  }
  const plugin = options.plugin ?? (nativeHealthAvailable() ? Health : null);
  if (!plugin) {
    return { status: "skipped", reason: "unavailable" };
  }

  const key = ownerKey(session.address);
  const force = Boolean(options.force);
  const now = options.now ?? Date.now;

  if (!force) {
    if (!isHealthSyncEnabled(session.address)) {
      return { status: "skipped", reason: "disabled" };
    }
    const rt = runtimeByOwner.get(key);
    if (rt?.lastSyncedAt !== null && rt?.lastSyncedAt !== undefined && now() - rt.lastSyncedAt < HEALTH_AUTO_SYNC_MIN_INTERVAL_MS) {
      return { status: "skipped", reason: "throttled" };
    }
    const existingAuto = inFlightAuto.get(key) ?? inFlightForced.get(key);
    if (existingAuto) return existingAuto;

    const promise = runSync(tcw, session.address, plugin, options).finally(() => {
      if (inFlightAuto.get(key) === promise) inFlightAuto.delete(key);
    });
    inFlightAuto.set(key, promise);
    return promise;
  }

  const existingForced = inFlightForced.get(key);
  if (existingForced) return existingForced;

  const promise = (async () => {
    const existingAuto = inFlightAuto.get(key);
    if (existingAuto) {
      await existingAuto.catch(() => undefined);
    }
    return runSync(tcw, session.address, plugin, options);
  })().finally(() => {
    if (inFlightForced.get(key) === promise) inFlightForced.delete(key);
  });
  inFlightForced.set(key, promise);
  return promise;
}

/**
 * Starts read-only foreground HealthKit sync for the active iOS session: runs immediately on
 * start and on every foreground resume (`visibilitychange` / focus / Capacitor `appStateChange`).
 */
export function startHealthForegroundSync(
  tcw: HealthAccessClient,
  options: Omit<SyncAppleHealthOptions, "interactive" | "force"> = {},
): () => void {
  const trigger = () => {
    void syncAppleHealthNow(tcw, { ...options, interactive: false, force: false });
  };
  trigger();
  return subscribeToForeground(trigger);
}
