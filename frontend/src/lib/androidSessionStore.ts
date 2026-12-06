// Android-only Keystore backing store for the backend session bearer (TC-4554).
// Explicitly scoped to Android (`Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android"`):
// iOS and macOS continue using their existing storage paths untouched.
import { Capacitor, registerPlugin } from "@capacitor/core";
import { SessionStore, type SessionBackingStore } from "@tinyboilerplate/client";

export const APP_SESSION_STORAGE_KEY = "xyz.tinycloud.tinychat:session";

interface AndroidSecureSessionPlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

const AndroidSecureSession = registerPlugin<AndroidSecureSessionPlugin>("AndroidSecureSession");

let androidStore: SessionStore | null = null;

/** Returns the Android Keystore backing store on Android Capacitor shells only; undefined on iOS/web/desktop. */
export function androidSessionBackingStore(
  plugin: AndroidSecureSessionPlugin = AndroidSecureSession,
): SessionBackingStore | undefined {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") {
    return undefined;
  }
  return {
    get: async (key) => (await plugin.get({ key })).value ?? null,
    set: (key, value) => plugin.set({ key, value }),
    remove: (key) => plugin.remove({ key }),
  };
}

/**
 * Starts non-blocking Android Keystore hydration early during boot (AppRoot.tsx)
 * so the in-memory SessionStore cache is populated before the first authenticated call.
 * No-op on iOS, web, and desktop.
 */
export function startAndroidSessionHydration(
  plugin: AndroidSecureSessionPlugin = AndroidSecureSession,
): void {
  const backingStore = androidSessionBackingStore(plugin);
  if (!backingStore) return;
  if (!androidStore) {
    androidStore = new SessionStore(APP_SESSION_STORAGE_KEY, { backingStore });
  }
  void androidStore.hydrate();
}

/**
 * Returns the app's SessionStore:
 * - On Android: the shared Keystore-backed store (started by `startAndroidSessionHydration`).
 * - On iOS, web, and desktop: a standard localStorage-backed SessionStore.
 */
export function getAppSessionStore(
  plugin: AndroidSecureSessionPlugin = AndroidSecureSession,
): SessionStore {
  const backingStore = androidSessionBackingStore(plugin);
  if (!backingStore) {
    return new SessionStore(APP_SESSION_STORAGE_KEY);
  }
  if (!androidStore) {
    androidStore = new SessionStore(APP_SESSION_STORAGE_KEY, { backingStore });
  }
  return androidStore;
}

/** For tests: reset the cached Android SessionStore singleton. */
export function resetAppSessionStoreForTest(): void {
  androidStore = null;
}
