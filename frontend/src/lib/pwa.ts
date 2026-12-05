/**
 * Exo as an installable web app (PWA): service worker registration, the update
 * prompt and the install prompt.
 *
 * The worker itself is built by vite-plugin-pwa (vite.config.ts): it precaches
 * the app shell and serves index.html for app navigations, and intercepts
 * nothing else — API and cross-origin traffic never touches a cache.
 *
 * Registration is decided here, before React renders, because the same
 * frontend/dist is bundled into the native shells, which must never register
 * it: Capacitor (capacitor://localhost on iOS, https://localhost on Android,
 * or the Vite dev server for live reload) and Tauri (tauri://localhost,
 * http://tauri.localhost). Their WebViews already serve the bundle from disk,
 * and a worker there would only pin a stale shell over a fresh app update.
 *
 * Updates: a new worker installs in the background and WAITS. The page shows
 * "New version available — Reload"; Reload tells the waiting worker to take
 * over and reloads once it has. Ignoring the prompt is safe too: the new
 * worker takes over by itself once every Exo tab is closed, so the next launch
 * runs the new version. Nothing ever swaps the shell under a running page
 * (a reload mid-recording would lose the voice note).
 */

export type ServiceWorkerDecision =
  | "register"
  | "skip:unsupported"
  | "skip:capacitor"
  | "skip:tauri"
  | "skip:dev";

export interface ServiceWorkerEnvironment {
  /** `"serviceWorker" in navigator` (false on insecure origins and custom schemes). */
  hasServiceWorker: boolean;
  /** `Capacitor.isNativePlatform()`. */
  isCapacitorNative: boolean;
  /** `"__TAURI_INTERNALS__" in window`. */
  isTauri: boolean;
  /** `location.protocol`, e.g. "https:". */
  protocol: string;
  /** `location.hostname`. */
  hostname: string;
  /** `location.port` ("" for the scheme's default port). */
  port: string;
  /** `import.meta.env.DEV`. */
  dev: boolean;
  /** VITE_PWA_DEV === "true": opt in to the worker under `vite dev`. */
  devEnabled: boolean;
}

/** Whether this page may register the service worker, and if not, why. */
export function serviceWorkerDecision(env: ServiceWorkerEnvironment): ServiceWorkerDecision {
  // The shells are checked first and by more than one signal: the runtime flags
  // are authoritative, the origins are a backstop should a flag ever be missing.
  if (env.isCapacitorNative) return "skip:capacitor";
  if (env.isTauri) return "skip:tauri";
  if (env.protocol === "capacitor:") return "skip:capacitor";
  if (env.protocol === "tauri:" || env.hostname === "tauri.localhost") return "skip:tauri";
  // Capacitor Android serves the bundle from https://localhost (no port). A
  // local `vite preview` always has a port, so it still registers.
  if (env.protocol === "https:" && env.hostname === "localhost" && env.port === "") return "skip:capacitor";
  if (!env.hasServiceWorker) return "skip:unsupported";
  if (env.dev && !env.devEnabled) return "skip:dev";
  return "register";
}

// ── Prompt state (one tiny external store for useSyncExternalStore) ──────────

/** Chromium's install prompt event (not in lib.dom). */
export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PwaState {
  /** A new version is installed and waiting for "Reload". */
  updateReady: boolean;
  /** Chromium offered to install the app (never on iOS, never once installed). */
  canInstall: boolean;
}

let state: PwaState = { updateReady: false, canInstall: false };
const listeners = new Set<() => void>();
let installEvent: BeforeInstallPromptEvent | null = null;
let waitingWorker: ServiceWorker | null = null;
let activeRegistration: ServiceWorkerRegistration | null = null;
let inFlightWebCheck: Promise<WebUpdateCheckResult> | null = null;

function setState(patch: Partial<PwaState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function subscribePwa(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPwaState(): PwaState {
  return state;
}

/** Running as an installed app (standalone window or iOS home screen). */
export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    window.matchMedia?.("(display-mode: window-controls-overlay)").matches === true
  );
}

/** Show Chromium's install dialog. Resolves true when the user installed. */
export async function promptInstall(): Promise<boolean> {
  const event = installEvent;
  if (!event) return false;
  installEvent = null;
  setState({ canInstall: false });
  await event.prompt();
  const choice = await event.userChoice;
  return choice.outcome === "accepted";
}

let reloading = false;

/** "Reload": let the waiting worker take over, then reload into the new version. */
export function applyUpdate(): void {
  const worker = waitingWorker;
  reloading = true;
  if (!worker) {
    window.location.reload();
    return;
  }
  // Workbox's generated worker (skipWaiting: false) listens for exactly this.
  worker.postMessage({ type: "SKIP_WAITING" });
}

// ── Registration ───────────────────────────────────────────────────────────

/** How often a long-lived page checks for a new version. */
const UPDATE_INTERVAL_MS = 60 * 60 * 1000;
/** Coming back to the page checks too, at most this often. */
const FOCUS_UPDATE_MIN_GAP_MS = 5 * 60 * 1000;

function watchForUpdates(registration: ServiceWorkerRegistration) {
  activeRegistration = registration;
  const offerUpdate = (worker: ServiceWorker | null) => {
    // No controller = the first install, not an update: nothing to reload into.
    if (!worker || !navigator.serviceWorker.controller) return;
    waitingWorker = worker;
    setState({ updateReady: true });
  };
  offerUpdate(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener("statechange", () => {
      if (installing.state === "installed") offerUpdate(registration.waiting ?? installing);
    });
  });

  // Only a reload the user asked for. The first install's clientsClaim also
  // fires controllerchange, and must not reload the page.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) window.location.reload();
  });

  let lastCheck = Date.now();
  const check = () => {
    if (!navigator.onLine) return;
    lastCheck = Date.now();
    registration.update().catch(() => {
      // Offline or a deploy in flight: the next check retries.
    });
  };
  window.setInterval(check, UPDATE_INTERVAL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - lastCheck > FOCUS_UPDATE_MIN_GAP_MS) check();
  });
}

export interface StaleChunkWatch {
  target?: EventTarget;
  fetch?: typeof globalThis.fetch;
  /** This bundle's commit; defaults to the one vite.config.ts baked in (none outside a Vite build). */
  commit?: string | null;
}

/**
 * A page left open across a deploy asks for lazy chunks the server no longer has; Pages answers a missing
 * /assets/*.js with index.html, so the import fails ("Couldn't open", or the TinyCloud panel's "This didn't load.",
 * which the SDK swallows but whose preload still fails here). On Vite's `vite:preloadError`, when this origin's
 * version.json names another commit, offer the same "New version available — Reload" as an installed update. A
 * failure while this build is still the deployed one (offline, a blip) offers nothing. The event is left to its
 * other listeners (the recorders show their own retry). Returns the unsubscribe.
 */
export function watchStaleChunks(watch: StaleChunkWatch = {}): () => void {
  const target = watch.target ?? window;
  const commit = watch.commit !== undefined ? watch.commit
    : typeof __EXO_BUILD_INFO__ === "object" && __EXO_BUILD_INFO__?.commit?.trim() || null;
  const fetchImpl = watch.fetch ?? globalThis.fetch;
  let checking = false;
  const onError = () => {
    if (!commit || checking || state.updateReady || typeof fetchImpl !== "function") return;
    checking = true;
    void fetchImpl("/version.json", { cache: "no-store", credentials: "omit" })
      .then(async (response) => {
        const body: unknown = response.ok ? await response.json() : null;
        const deployed = body && typeof body === "object" && "commit" in body && typeof body.commit === "string" ? body.commit : null;
        if (deployed && deployed !== commit) setState({ updateReady: true });
      })
      .catch(() => { /* Not JSON (no version.json here) or offline: nothing to offer. */ })
      .finally(() => { checking = false; });
  };
  target.addEventListener("vite:preloadError", onError);
  return () => target.removeEventListener("vite:preloadError", onError);
}

/**
 * Decide, record and (on the web) register. Call once, before rendering. The
 * decision lands on <html data-exo-sw="…"> so the shells' smoke tests (and
 * anyone debugging) can see it.
 */
export function setupPwa(env: ServiceWorkerEnvironment): ServiceWorkerDecision {
  const decision = serviceWorkerDecision(env);
  document.documentElement.dataset.exoSw = decision;
  // The web, with or without a service worker; the shells serve their chunks from the app bundle.
  if (decision === "register" || decision === "skip:unsupported") watchStaleChunks();
  if (decision !== "register") return decision;

  window.addEventListener("beforeinstallprompt", (event) => {
    // Keep Chromium's mini-infobar quiet; the app shows its own "Install Exo".
    event.preventDefault();
    installEvent = event as BeforeInstallPromptEvent;
    setState({ canInstall: !isStandalone() });
  });
  window.addEventListener("appinstalled", () => {
    installEvent = null;
    setState({ canInstall: false });
  });

  // vite-plugin-pwa serves the dev worker under a different name.
  const url = env.dev ? "/dev-sw.js?dev-sw" : "/sw.js";
  const register = () => {
    navigator.serviceWorker
      .register(url, { scope: "/", updateViaCache: "none" })
      .then(watchForUpdates)
      .catch((error: unknown) => {
        console.warn("[exo] service worker registration failed", error);
      });
  };
  // After load, so the worker's precache download does not compete with boot.
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
  return decision;
}

export type WebUpdateCheckResult =
  | "update_available"
  | "up_to_date"
  | "offline"
  | "unsupported"
  | "error";

export interface CheckForWebUpdateOptions {
  env?: ServiceWorkerEnvironment;
  registration?: ServiceWorkerRegistration | null;
  fetch?: typeof globalThis.fetch;
  commit?: string | null;
  online?: boolean;
  swInstallTimeoutMs?: number;
  versionTimeoutMs?: number;
}

const SW_INSTALL_WAIT_MS = 4000;
const VERSION_FETCH_TIMEOUT_MS = 8000;

function currentServiceWorkerEnv(): ServiceWorkerEnvironment {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return {
    hasServiceWorker: typeof navigator !== "undefined" && "serviceWorker" in navigator,
    isCapacitorNative: typeof cap?.isNativePlatform === "function" ? cap.isNativePlatform() : false,
    isTauri: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
    protocol: typeof location !== "undefined" ? location.protocol : "",
    hostname: typeof location !== "undefined" ? location.hostname : "",
    port: typeof location !== "undefined" ? location.port : "",
    dev: Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV),
    devEnabled: (import.meta as { env?: { VITE_PWA_DEV?: string } }).env?.VITE_PWA_DEV === "true",
  };
}

function waitForInstalledWorker(
  registration: ServiceWorkerRegistration,
  worker: ServiceWorker,
  timeoutMs: number,
): Promise<ServiceWorker | null> {
  if (worker.state === "installed") return Promise.resolve(registration.waiting ?? worker);
  if (worker.state === "redundant" || worker.state === "activated") return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (found: ServiceWorker | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener("statechange", onChange);
      resolve(found);
    };
    const onChange = () => {
      if (worker.state === "installed") finish(registration.waiting ?? worker);
      else if (worker.state === "redundant" || worker.state === "activated") finish(null);
    };
    const timer = setTimeout(() => finish(registration.waiting ?? null), timeoutMs);
    worker.addEventListener("statechange", onChange);
  });
}

async function fetchVersionCommit(
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<{ ok: true; commit: string | null } | { ok: false }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : controller.signal;
    const response = await fetchImpl("/version.json", {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!response.ok) return { ok: false };
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || Array.isArray(body) || !("commit" in body)) {
      return { ok: false };
    }
    const raw = (body as { commit: unknown }).commit;
    if (raw === null) return { ok: true, commit: null };
    if (typeof raw !== "string") return { ok: false };
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64 || !/^[0-9a-zA-Z._-]+$/.test(trimmed)) {
      return { ok: false };
    }
    return { ok: true, commit: trimmed };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function runWebUpdateCheck(options: CheckForWebUpdateOptions): Promise<WebUpdateCheckResult> {
  const env = options.env ?? currentServiceWorkerEnv();
  const decision = serviceWorkerDecision(env);
  if (decision === "skip:tauri" || decision === "skip:capacitor") return "unsupported";
  const online = options.online ?? (typeof navigator !== "undefined" ? navigator.onLine !== false : true);
  if (!online) return "offline";

  let swChecked = false;
  let swFailed = false;
  if (decision === "register") {
    const swContainer = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    const controller = swContainer?.controller ?? null;
    let reg = options.registration !== undefined ? options.registration : activeRegistration;
    if (!reg && typeof swContainer?.getRegistration === "function") {
      try {
        reg = (await swContainer.getRegistration()) ?? null;
      } catch {
        reg = null;
      }
    }
    if (reg) {
      if (reg.waiting && controller) {
        waitingWorker = reg.waiting;
        setState({ updateReady: true });
        return "update_available";
      }
      try {
        await reg.update();
        swChecked = true;
        if (reg.waiting && controller) {
          waitingWorker = reg.waiting;
          setState({ updateReady: true });
          return "update_available";
        }
        if (reg.installing && controller) {
          const installed = await waitForInstalledWorker(
            reg,
            reg.installing,
            options.swInstallTimeoutMs ?? SW_INSTALL_WAIT_MS,
          );
          if (installed) {
            waitingWorker = installed;
            setState({ updateReady: true });
            return "update_available";
          }
        }
      } catch {
        swFailed = true;
      }
    }
  }

  const commit =
    options.commit !== undefined
      ? options.commit
      : typeof __EXO_BUILD_INFO__ === "object" && __EXO_BUILD_INFO__?.commit?.trim() || null;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (commit && typeof fetchImpl === "function") {
    const version = await fetchVersionCommit(fetchImpl, options.versionTimeoutMs ?? VERSION_FETCH_TIMEOUT_MS);
    if (version.ok) {
      if (version.commit && version.commit !== commit) {
        setState({ updateReady: true });
        return "update_available";
      }
      return "up_to_date";
    }
    if (!swChecked) return "error";
  }

  if (swFailed) return "error";
  if (swChecked) return "up_to_date";
  return commit ? "error" : "up_to_date";
}

/** Manually check for a web update via the active service worker and/or /version.json without auto-reloading. */
export function checkForWebUpdate(options?: CheckForWebUpdateOptions): Promise<WebUpdateCheckResult> {
  if (options) return runWebUpdateCheck(options);
  if (inFlightWebCheck) return inFlightWebCheck;
  const pending = runWebUpdateCheck({}).finally(() => {
    if (inFlightWebCheck === pending) inFlightWebCheck = null;
  });
  inFlightWebCheck = pending;
  return pending;
}

/** Test helper: clear module-level PWA update state between test cases. */
export function __resetPwaForTests(): void {
  state = { updateReady: false, canInstall: false };
  installEvent = null;
  waitingWorker = null;
  activeRegistration = null;
  inFlightWebCheck = null;
  reloading = false;
}
