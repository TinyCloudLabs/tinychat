import type { SessionStore } from "@tinyboilerplate/client";

import { DeadlineExceededError, withDeadline } from "./abortTimeout";

/**
 * TC-514 — restoring a persisted session must survive launching offline.
 *
 * On boot App restores two sessions that both live on this device: the backend
 * Bearer session (`SessionStore`) and the TinyCloud session
 * (`tinycloud:session:<address>`, read by restoreTinyCloudWebSession). The
 * restore used to clear the Bearer session on ANY failure — including the
 * network error from fetching /api/manifest — so opening the app on a phone
 * without signal signed the user out although nothing about the session was
 * wrong, and "Try again" then ran a full OpenKey sign-in.
 *
 * The rule here: only a verdict ABOUT THE SESSION may end it. Failing to REACH
 * something the restore needs (the manifest, a TinyCloud host) says nothing
 * about the session, so both sessions are kept and the caller gets
 * `unavailable` to retry from. The SDK's definitive statuses (expired, corrupt,
 * missing, stale …) still clear exactly as before.
 *
 * DOM-free and dependency-injected (the billingConfigPolicy idiom) so the
 * classification and the retry path are unit-asserted, not eyeballed.
 */

/** The SessionStore surface the restore reads and, on a verdict, clears. */
export type RestoreSessionStore = Pick<
  SessionStore,
  "hasSession" | "isExpired" | "getAddress" | "getToken" | "clear"
>;

/** What restoreTinyCloudWebSession resolves with (status is the SDK's). */
export interface RestoreAttempt<T> {
  status: string;
  tcw: T | null;
  error?: Error;
}

export interface RestoreDeps<M, T> {
  /** Durable capture handoff before an auth verdict clears the local token. */
  beforeClear?: () => Promise<void>;
  /**
   * Load the app manifest. ANY rejection counts as unreachable: the manifest is
   * public app config, so failing to get it — network, 5xx, a backend that is
   * still starting — is never an answer about this user's session.
   */
  loadManifest: () => Promise<M>;
  /** restoreTinyCloudWebSession, bound to the app's host + restore config. */
  restore: (address: string, manifest: M) => Promise<RestoreAttempt<T>>;
  /** Clean up a client returned by a `restore` call that resolved after its deadline expired. */
  cleanupLateRestore?: (tcw: T) => void;
  /** Explicit lease bootstrap verifies one live read before publishing its client. Details: TC-2872 */
  renewalVerification?: {
    /** Runs under RENEWAL_READ_DEADLINE_MS; pass `signal` to the read. A hang returns `unavailable`. */
    read: (tcw: T, signal: AbortSignal) => Promise<void>;
    signOut: (tcw: T) => Promise<void>;
    cleanup: (tcw: T) => void;
    /**
     * D2: the bearer has lapsed (or is gone), but a verified renewal receipt can carry `address`'s session. After the
     * live read, `bearer` exchanges the lease-restored session for a new bearer and stores it; it throws an error
     * carrying `status` like `read`. Without it, a lapsed bearer signs out as before. Runs under
     * RENEWAL_REISSUE_DEADLINE_MS (nonce + proof + verify-renewal); pass `signal` to both fetches.
     */
    reissue?: {
      address: string;
      /** Optional nonce prefetch started in parallel with `read` when `lapsed` is true. */
      prefetchNonce?: (signal: AbortSignal) => Promise<string>;
      bearer: (tcw: T, signal: AbortSignal, prefetchedNonce?: Promise<string>) => Promise<void>;
    };
  };
  /** True when the browser reports no connectivity (`navigator.onLine`). */
  isOffline: () => boolean;
  /** Tests only: override the restore and renewal deadlines. */
  deadlines?: { restoreMs?: number; readMs?: number; reissueMs?: number };
}

/**
 * Deadline on the boot restore call (including local-copy setup, WASM init, and SDK session restore).
 * Past this, restore settles as `unavailable` without clearing the saved session so the user sees Try again.
 */
export const RESTORE_SESSION_DEADLINE_MS = 15_000;

/**
 * Deadlines on the day-30 renewal path (S3). A hanging network used to leave restore on
 * "booting" forever; past these it is `unavailable` and the app's online/visibility retries
 * take over. Generous on purpose: a slow link must not read as a failure. A timeout is never
 * a verdict about the session, so it never signs out (only 401/403 do).
 */
export const RENEWAL_READ_DEADLINE_MS = 15_000;
/** Nonce, renewal proof and verify-renewal together. */
export const RENEWAL_REISSUE_DEADLINE_MS = 20_000;

export type RestoreOutcome<T> =
  | { kind: "restored"; address: string; tcw: T }
  /** No session to restore, or the session itself was refused (cleared). */
  | { kind: "signedOut" }
  /** Couldn't reach what restore needs. BOTH sessions are kept; retry later. */
  | { kind: "unavailable"; message: string }
  /** An unexpected, non-network failure. Cleared, as before TC-514. */
  | { kind: "failed"; message: string };

/** `code` of the client's RestoredSessionMissingSpaceError (packages/client/src/tinycloud.ts). */
const MISSING_SPACE_CODE = "restored-session-missing-space";

export const MISSING_SPACE_MESSAGE =
  "Your saved session is missing its TinyCloud space, so TinyCloud One can't open or save your notes with it. Tap Sign in to sign in again; notes recorded on this device stay on it until they upload.";

function isMissingSpaceError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === MISSING_SPACE_CODE;
}

export type RestoreFailureKind = "transient" | "auth";

const OFFLINE_MESSAGE = "You're offline. TinyCloud One will reconnect when you're back online.";
const UNREACHABLE_MESSAGE = "Can't reach TinyCloud One right now. You're still signed in.";

export function restoreUnavailableMessage(offline: boolean): string {
  return offline ? OFFLINE_MESSAGE : UNREACHABLE_MESSAGE;
}

export function browserIsOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

// What a failed fetch looks like per engine: Chromium/Android WebView, Firefox,
// Safari/WKWebView, React Native, undici (Node/Bun).
const NETWORK_FAILURE =
  /failed to fetch|networkerror|load failed|network request failed|fetch failed|timed? ?out/i;

/**
 * Does this error mean "couldn't reach the server" rather than "the server (or
 * the stored session) said no"? Network-level fetch failures, aborts/timeouts,
 * and 408/429/5xx responses qualify. Follows `cause` a few links, because SDK
 * layers wrap the underlying fetch error.
 */
export function isTransientRestoreError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    if (typeof current === "object") {
      const { name, message, status } = current as {
        name?: unknown;
        message?: unknown;
        status?: unknown;
      };
      if (name === "AbortError" || name === "TimeoutError") return true;
      if (typeof status === "number" && (status >= 500 || status === 408 || status === 429)) {
        return true;
      }
      if (typeof message === "string") {
        if (NETWORK_FAILURE.test(message)) return true;
        if (/\bHTTP (5\d\d|408|429)\b/.test(message)) return true;
      }
      current = (current as { cause?: unknown }).cause;
    } else {
      return typeof current === "string" && NETWORK_FAILURE.test(current);
    }
  }
  return false;
}

/**
 * Classify a restore that did not come back `restored`.
 *
 * Every status except `restore-failed` is a verdict the SDK reached by reading
 * the stored session itself (missing / expired / corrupt / stale /
 * storage-unavailable / disabled) — no network involved, so retrying cannot
 * change it: `auth`, clear it. `restore-failed` wraps whatever threw while
 * rebuilding the session, which includes the host-registry lookup; that is
 * `transient` when the error is a network one, or when the device is offline
 * (an offline device cannot tell the two apart, and keeping the session until
 * it is back online costs one more restore, while clearing it costs a sign-in).
 */
export function classifyRestoreFailure(
  result: { status: string; error?: unknown },
  offline: boolean,
): RestoreFailureKind {
  if (result.status !== "restore-failed") return "auth";
  return offline || isTransientRestoreError(result.error) ? "transient" : "auth";
}

/** What a person who had a session sees on the signed-out screen when it is refused: it cannot say why, because the refusal is the same for an erased account. */
export const SESSION_ENDED_NOTICE = "Your session is no longer valid. Sign in again.";

/**
 * Restore the persisted session, clearing the Bearer session ONLY on a verdict
 * about it. Safe to call again after `unavailable` — that is the retry path.
 */
export async function restorePersistedSession<M, T>(
  sessionStore: RestoreSessionStore,
  deps: RestoreDeps<M, T>,
): Promise<RestoreOutcome<T>> {
  const renewal = deps.renewalVerification;
  const lapsed = !sessionStore.hasSession() || sessionStore.isExpired();
  if (lapsed && !renewal?.reissue) {
    await deps.beforeClear?.();
    return { kind: "signedOut" };
  }
  const address = lapsed ? renewal!.reissue!.address : sessionStore.getAddress();
  if (!address || (!lapsed && !sessionStore.getToken())) {
    await deps.beforeClear?.();
    sessionStore.clear();
    return { kind: "signedOut" };
  }
  const unavailable = (): RestoreOutcome<T> => ({
    kind: "unavailable",
    message: restoreUnavailableMessage(deps.isOffline()),
  });

  let manifest: M;
  try {
    manifest = await deps.loadManifest();
  } catch {
    return unavailable();
  }

  let restored: RestoreAttempt<T>;
  let restoreTimedOut = false;
  try {
    const attempt = Promise.resolve().then(() => deps.restore(address, manifest));
    attempt.then(
      (late) => {
        if (restoreTimedOut && late.status === "restored" && late.tcw) {
          try {
            (deps.cleanupLateRestore ?? deps.renewalVerification?.cleanup)?.(late.tcw);
          } catch {
            // Best-effort cleanup of a late-resolving restore client.
          }
        }
      },
      () => {},
    );
    restored = await withDeadline(
      deps.deadlines?.restoreMs ?? RESTORE_SESSION_DEADLINE_MS,
      () => attempt,
    );
  } catch (caught) {
    if (caught instanceof DeadlineExceededError) restoreTimedOut = true;
    // restoreTinyCloudWebSession reports its failures as a status; reaching
    // here means something outside it threw. Same split as a status would get.
    if (classifyRestoreFailure({ status: "restore-failed", error: caught }, deps.isOffline()) === "transient") {
      return unavailable();
    }
    await deps.beforeClear?.();
    sessionStore.clear();
    return { kind: "failed", message: caught instanceof Error ? caught.message : "Unexpected error" };
  }

  if (restored.status === "restored" && restored.tcw) {
    if (renewal) {
      try {
        const tcw = restored.tcw;
        if (lapsed) {
          const nonceController = renewal.reissue?.prefetchNonce ? new AbortController() : undefined;
          let prefetchedNonce: Promise<string> | undefined;
          if (renewal.reissue?.prefetchNonce && nonceController) {
            prefetchedNonce = Promise.resolve().then(() => renewal.reissue!.prefetchNonce!(nonceController.signal));
            prefetchedNonce.catch(() => {});
          }
          try {
            await withDeadline(deps.deadlines?.readMs ?? RENEWAL_READ_DEADLINE_MS, (signal) => renewal.read(tcw, signal));
          } catch (readError) {
            nonceController?.abort();
            throw readError;
          }
          await withDeadline(deps.deadlines?.reissueMs ?? RENEWAL_REISSUE_DEADLINE_MS, (signal) => {
            const onAbort = () => nonceController?.abort(signal.reason);
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
            return renewal.reissue!.bearer(tcw, signal, prefetchedNonce).finally(() => {
              signal.removeEventListener("abort", onAbort);
            });
          });
        } else {
          await withDeadline(deps.deadlines?.readMs ?? RENEWAL_READ_DEADLINE_MS, (signal) => renewal.read(tcw, signal));
        }
      } catch (error) {
        const refusal = error as { status?: number; meta?: { status?: number } } | null;
        const status = refusal?.meta?.status ?? refusal?.status;
        if (status === 401 || status === 403) {
          try {
            try {
              await deps.beforeClear?.();
            } finally {
              await renewal.signOut(restored.tcw);
            }
          } catch {
            console.warn("[session] renewal sign-out cleanup failed");
          } finally {
            sessionStore.clear();
          }
          return { kind: "signedOut" };
        }
        renewal.cleanup(restored.tcw);
        return unavailable();
      }
    }
    return { kind: "restored", address, tcw: restored.tcw };
  }
  if (isMissingSpaceError(restored.error)) {
    // The stored session cannot work, so it is cleared like any refused one, but the user is
    // told why instead of landing on an unexplained sign-in screen.
    console.error("[session] restored session has no space");
    await deps.beforeClear?.();
    sessionStore.clear();
    return { kind: "failed", message: MISSING_SPACE_MESSAGE };
  }
  if (classifyRestoreFailure(restored, deps.isOffline()) === "transient") {
    return unavailable();
  }
  await deps.beforeClear?.();
  sessionStore.clear();
  return { kind: "signedOut" };
}
