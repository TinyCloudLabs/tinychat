/**
 * Network-aware policy for automatic background sync and local-first prefetch.
 *
 * Foreground user actions always run immediately. Background catch-up and
 * replica fills pause when the device is offline, on iOS Low Data Mode
 * (`NWPath.isConstrained`), browser Save-Data (`navigator.connection.saveData`),
 * iOS Low Power Mode, or a 2G / slow-2G link, then resume automatically once
 * conditions clear.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export type EffectiveConnectionType = "slow-2g" | "2g" | "3g" | "4g" | "unknown";

export interface NetworkConditions {
  online: boolean;
  /** True on iOS Low Data Mode (NWPath.isConstrained) or browser Save-Data. */
  constrained: boolean;
  /** True on cellular / Personal Hotspot (NWPath.isExpensive) or cellular connection. */
  expensive: boolean;
  /** True when iOS Low Power Mode is enabled. */
  lowPowerMode: boolean;
  effectiveType: EffectiveConnectionType;
}

export interface BackgroundSyncNetworkPolicy {
  /** Default false: pause background sync in Low Data Mode / Save-Data. */
  allowConstrained?: boolean;
  /** Default true: allow on normal cellular unless Wi-Fi-only is requested. */
  allowExpensive?: boolean;
  /** Default false: pause background sync in Low Power Mode. */
  allowLowPowerMode?: boolean;
}

interface NativeNetworkSnapshot {
  online?: boolean;
  constrained?: boolean;
  expensive?: boolean;
  lowPowerMode?: boolean;
  interface?: string;
}

interface NetworkConditionsNativePlugin {
  status(): Promise<NativeNetworkSnapshot>;
  addListener(event: "change", listener: (snapshot: NativeNetworkSnapshot) => void): Promise<PluginListenerHandle>;
}

interface NavigatorConnectionLike {
  saveData?: boolean;
  effectiveType?: string;
  type?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

let nativePlugin: NetworkConditionsNativePlugin | null = null;
let nativeSnapshot: NativeNetworkSnapshot | null = null;
let nativeHooked = false;
let webHooked = false;
let testOverride: Partial<NetworkConditions> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function browserConnection(): NavigatorConnectionLike | null {
  if (typeof navigator === "undefined") return null;
  const conn = (navigator as Navigator & { connection?: NavigatorConnectionLike }).connection;
  return conn && typeof conn === "object" ? conn : null;
}

function normalizeEffectiveType(raw: string | undefined): EffectiveConnectionType {
  if (raw === "slow-2g" || raw === "2g" || raw === "3g" || raw === "4g") return raw;
  return "unknown";
}

function ensureHooks(): void {
  if (!webHooked && typeof window !== "undefined") {
    webHooked = true;
    if (typeof window.addEventListener === "function") {
      window.addEventListener("online", notify);
      window.addEventListener("offline", notify);
    }
    browserConnection()?.addEventListener?.("change", notify);
  }
  if (!nativeHooked && Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NetworkConditions")) {
    nativeHooked = true;
    nativePlugin ??= registerPlugin<NetworkConditionsNativePlugin>("NetworkConditions");
    const apply = (next: NativeNetworkSnapshot) => {
      nativeSnapshot = next;
      notify();
    };
    void nativePlugin.addListener("change", apply).catch(() => undefined);
    void nativePlugin.status().then(apply).catch(() => undefined);
  }
}

export function currentNetworkConditions(): NetworkConditions {
  const conn = browserConnection();
  const baseOnline = typeof navigator === "undefined" ? true : navigator.onLine !== false;
  const base: NetworkConditions = {
    online: nativeSnapshot?.online ?? baseOnline,
    constrained: Boolean(nativeSnapshot?.constrained || conn?.saveData),
    expensive: Boolean(nativeSnapshot?.expensive || conn?.type === "cellular"),
    lowPowerMode: Boolean(nativeSnapshot?.lowPowerMode),
    effectiveType: normalizeEffectiveType(conn?.effectiveType),
  };
  return testOverride ? { ...base, ...testOverride } : base;
}

/** True when automatic background sync is allowed under the current network/power state. */
export function backgroundSyncAllowed(
  conditions: NetworkConditions = currentNetworkConditions(),
  policy: BackgroundSyncNetworkPolicy = {},
): boolean {
  if (!conditions.online) return false;
  if (conditions.constrained && !policy.allowConstrained) return false;
  if (conditions.lowPowerMode && !policy.allowLowPowerMode) return false;
  if (conditions.expensive && policy.allowExpensive === false) return false;
  if (conditions.effectiveType === "slow-2g" || conditions.effectiveType === "2g") return false;
  return true;
}

export function subscribeNetworkConditions(listener: () => void): () => void {
  ensureHooks();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tests only: override network/power conditions and fire change listeners. */
export function __setNetworkConditionsForTests(override: Partial<NetworkConditions> | null): void {
  testOverride = override;
  notify();
}
