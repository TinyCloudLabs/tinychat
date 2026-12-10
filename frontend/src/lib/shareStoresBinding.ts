import { afterFeedFirst } from "./localFirst/requestLanes";
import type { RecordSpace } from "./nativeShares/spaceRecords";
import { bindSharedWithMe, type SharedWithMeSpace } from "./sharedWithMe";

// Used by App. The share stores (Chat's shared-with-me, Library's recording shares) are not the Feed's: a Feed landing
// binds them after its first network load (afterFeedFirst), and sign-out clears them at once. The recording-share
// stores' module (and the share SDK it brings) is loaded only then, so it stays off the startup chunk. This module
// must not import it statically.

type NativeShares = Pick<typeof import("./nativeShares/receivedShares"), "bindNativeShares">;

export type ShareStoreSpace = RecordSpace & SharedWithMeSpace;

/** Waits before each new try at loading the recording-share stores' module; after the last one, the failure is logged. */
export const NATIVE_SHARES_RETRY_MS: readonly number[] = [2_000, 10_000, 30_000];

let chunk: Promise<NativeShares> | undefined;
/** Loads the module once; a failed load is forgotten, so the next call asks again. */
function loadNativeShares(): Promise<NativeShares> {
  return chunk ??= import("./nativeShares/receivedShares").catch((error: unknown) => {
    chunk = undefined;
    throw error;
  });
}

export interface ShareStoreDeps {
  load: () => Promise<NativeShares>;
  bindSharedWithMe: (space: SharedWithMeSpace | null) => Promise<void>;
  afterFeedFirst: <T>(work: () => Promise<T>) => Promise<T>;
  retryMs: readonly number[];
  onLoadFailed: (error: unknown) => void;
}

const defaultDeps: ShareStoreDeps = {
  load: loadNativeShares,
  bindSharedWithMe,
  afterFeedFirst,
  retryMs: NATIVE_SHARES_RETRY_MS,
  onLoadFailed: (error) => console.error("[shares] Could not load the recording-share stores", error),
};

/** Whether the recording-share stores were bound (and so must be cleared on sign-out). */
let nativeSharesBound = false;

/**
 * Binds the share stores to `space` once the Feed's first load allows, or clears them at once for `null`. Returns the
 * cancel for a space that is no longer current. A failed load of the recording-share stores' module is retried after
 * each of `retryMs`, then reported: the stores are not left waiting without a word.
 */
export function bindShareStores(space: ShareStoreSpace | null, overrides: Partial<ShareStoreDeps> = {}): () => void {
  const deps = { ...defaultDeps, ...overrides };
  if (!space) {
    void deps.bindSharedWithMe(null).catch(() => {});
    if (nativeSharesBound) {
      nativeSharesBound = false;
      void deps.load().then(({ bindNativeShares }) => bindNativeShares(null)).catch(() => {});
    }
    return () => {};
  }
  let current = true;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const bindNative = async (attempt: number): Promise<void> => {
    let shares: NativeShares;
    try {
      shares = await deps.load();
    } catch (error) {
      if (!current) return;
      const wait = deps.retryMs[attempt];
      if (wait === undefined) deps.onLoadFailed(error);
      else retry = setTimeout(() => { void bindNative(attempt + 1); }, wait);
      return;
    }
    if (!current) return;
    nativeSharesBound = true;
    shares.bindNativeShares(space);
  };
  void deps.afterFeedFirst(async () => {
    if (!current) return;
    void deps.bindSharedWithMe(space).catch(() => {});
    await bindNative(0);
  }).catch(() => {});
  return () => {
    current = false;
    clearTimeout(retry);
  };
}

/** Tests only. */
export function resetShareStoresForTests(): void {
  nativeSharesBound = false;
  chunk = undefined;
}
