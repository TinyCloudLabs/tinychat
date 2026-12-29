// tinycloud.chat and home.tinycloud.xyz serve the same build as the canonical TinyCloud One origin, tinycloud.one.
// Visitors on either legacy host move to tinycloud.one, unless this browser holds recording work or Home answers that
// exist only on that legacy origin. Heavy IndexedDB/voice-notes inspection lives in originMoveLegacy.ts so canonical
// tinycloud.one never pays for it at boot.

import { clearAllHeldAnswers, countStoredAnswers } from "@/feed/answerOutbox";
import { clearAllPostDrafts, countPostDrafts } from "@/feed/postAnswers";
import type { UploadState } from "./audioUpload";
import { sameTabReturnState } from "./connectors/googleOAuthReturn";
import { currentStorageAccountSpace } from "./storageStatus";

export const CANONICAL_ORIGIN = "https://tinycloud.one";
export const HOME_ORIGIN = "https://home.tinycloud.xyz";
export const LEGACY_HOSTNAMES: readonly string[] = ["tinycloud.chat", "home.tinycloud.xyz"];
export const CANONICAL_VERSION_URL = `${CANONICAL_ORIGIN}/version.json`;
export const HOLD_COOKIE = "tc_hold";
const HOLD_COOKIE_MAX_AGE_SECONDS = 400 * 86_400;

export function setHoldCookie(hold: boolean, doc: { cookie: string } | undefined = globalThis.document): void {
  if (!doc) return;
  try {
    doc.cookie = hold
      ? `${HOLD_COOKIE}=1; Path=/; Max-Age=${HOLD_COOKIE_MAX_AGE_SECONDS}; Secure; SameSite=Lax`
      : `${HOLD_COOKIE}=; Path=/; Max-Age=0; Secure; SameSite=Lax`;
  } catch {
    // Cookies unavailable: the move logic still holds; only the edge guard is missing.
  }
}

export const ORIGIN_MOVE_RECHECK_MS = 30_000;
export const CANONICAL_VERSION_TIMEOUT_MS = 5_000;

export interface LocalRecordingWork {
  saving: number;
  localAudio: readonly string[];
  unclaimed: number;
  otherAccount: number;
  signedIn: boolean;
  heldAnswers: number;
  unsentAnswers: number;
  postDrafts: number;
  otherAccountAnswers: number;
}

export const NO_LOCAL_WORK: LocalRecordingWork = {
  saving: 0, localAudio: [], unclaimed: 0, otherAccount: 0, signedIn: false, heldAnswers: 0, unsentAnswers: 0, postDrafts: 0,
  otherAccountAnswers: 0,
};

export function holdsOriginMove(work: LocalRecordingWork): boolean {
  return work.saving !== 0 || work.localAudio.length > 0 || work.unclaimed > 0 || work.otherAccount > 0 || holdsAnswers(work);
}

export function holdsAnswers(work: LocalRecordingWork): boolean {
  return work.heldAnswers > 0 || work.unsentAnswers > 0 || work.postDrafts > 0 || work.otherAccountAnswers > 0;
}

export function storedAnswerWork(storage: Pick<Storage, "length" | "key" | "getItem">, space: string | null):
  Pick<LocalRecordingWork, "heldAnswers" | "unsentAnswers" | "postDrafts" | "otherAccountAnswers"> {
  const own = countStoredAnswers(storage, undefined, space ?? undefined);
  const postDrafts = countPostDrafts(storage, undefined, space ?? undefined);
  let otherAccountAnswers = 0;
  if (space !== null) {
    const all = countStoredAnswers(storage);
    otherAccountAnswers = all.held + all.unsent + countPostDrafts(storage) - own.held - own.unsent - postDrafts;
  }
  return { heldAnswers: own.held, unsentAnswers: own.unsent, postDrafts, otherAccountAnswers };
}

export function clearMovedAnswers(): void {
  clearAllHeldAnswers();
  clearAllPostDrafts();
}

const UNKNOWN_WORK: LocalRecordingWork = { ...NO_LOCAL_WORK, saving: Number.POSITIVE_INFINITY };

export type OriginMoveDecision =
  | { kind: "stay" }
  | { kind: "move"; url: string }
  | { kind: "hold"; work: LocalRecordingWork };

export interface OriginMoveEnv {
  factory?: IDBFactory | null;
  storage?: Pick<Storage, "length" | "key" | "getItem"> | null;
  space?: string | null;
}

export function isLegacyOrigin(loc: Pick<Location, "hostname">): boolean {
  return LEGACY_HOSTNAMES.includes(loc.hostname);
}

export function canonicalUrlFor(loc: Pick<Location, "pathname" | "search" | "hash">): string {
  return CANONICAL_ORIGIN + loc.pathname + loc.search + loc.hash;
}

export function originMoveExemption(
  loc: Pick<Location, "pathname" | "search">,
  opener: boolean,
): "popup" | "oauth-return" | "agents" | "legacy" | null {
  if (opener) return "popup";
  if (sameTabReturnState(loc.search) !== null) return "oauth-return";
  if (/^\/agents(?:\/|$)/.test(loc.pathname)) return "agents";
  if (new URLSearchParams(loc.search).get("legacy") === "1") return "legacy";
  return null;
}

export interface CanonicalBuildCheck {
  fetch?: typeof globalThis.fetch;
  commit?: string | null;
  timeoutMs?: number;
}

export async function canonicalServesThisBuild(check: CanonicalBuildCheck = {}): Promise<boolean> {
  const commit = check.commit !== undefined ? check.commit
    : typeof __EXO_BUILD_INFO__ === "object" && __EXO_BUILD_INFO__?.commit?.trim() || null;
  const fetchImpl = check.fetch ?? globalThis.fetch;
  if (!commit || typeof fetchImpl !== "function") return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), check.timeoutMs ?? CANONICAL_VERSION_TIMEOUT_MS);
  try {
    const response = await fetchImpl(CANONICAL_VERSION_URL, { cache: "no-store", credentials: "omit", signal: controller.signal });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return !!body && typeof body === "object" && "commit" in body && body.commit === commit;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const deferrals = new Set<object>();
const deferralEnded = new Set<() => void>();

export function onOriginMoveDeferralEnded(listener: () => void): () => void {
  deferralEnded.add(listener);
  return () => { deferralEnded.delete(listener); };
}

export function deferOriginMove(env: { location?: Pick<Location, "hostname">; holdCookie?: (hold: boolean) => void } = {}): () => void {
  const here = env.location ?? globalThis.location;
  if (here && isLegacyOrigin(here)) (env.holdCookie ?? setHoldCookie)(true);
  const token = {};
  deferrals.add(token);
  return () => {
    if (!deferrals.delete(token) || deferrals.size > 0) return;
    for (const listener of [...deferralEnded]) listener();
  };
}

export function isOriginMoveDeferred(): boolean {
  return deferrals.size > 0;
}

function hasLegacyStorageKeys(storage: Pick<Storage, "length" | "key"> | null): boolean {
  if (!storage) return false;
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    if (
      key.startsWith("exo.transcriber.uploadPending:")
      || key.startsWith("exo.voiceNotes.note.")
      || key.startsWith("exo.voiceNotes.privateCloudJobs:")
    ) {
      return true;
    }
  }
  return false;
}

export async function countLocalOnlyRecordingWork(env: OriginMoveEnv = {}): Promise<LocalRecordingWork> {
  const factory = env.factory !== undefined ? env.factory : typeof indexedDB === "undefined" ? null : indexedDB;
  const storage = env.storage !== undefined ? env.storage : globalThis.localStorage ?? null;
  if (!factory && !hasLegacyStorageKeys(storage)) {
    const space = env.space !== undefined ? env.space : currentStorageAccountSpace();
    return {
      ...NO_LOCAL_WORK,
      ...(storage ? storedAnswerWork(storage, space) : {}),
    };
  }
  const { countLocalOnlyRecordingWorkLegacy } = await import("./originMoveLegacy");
  return countLocalOnlyRecordingWorkLegacy(env);
}

export async function readAccountLocalRecordingInventory(input: {
  did: string | null;
  factory?: IDBFactory | null;
  storage?: Pick<Storage, "length" | "key" | "getItem"> | null;
}): Promise<{ count: number; ids?: readonly string[]; recordingIds: readonly string[]; uploads: number; uncheckedWork: boolean }> {
  if (!input.did) return { count: 0, ids: [], recordingIds: [], uploads: 0, uncheckedWork: false };
  const { readAccountLocalRecordingInventoryLegacy } = await import("./originMoveLegacy");
  return readAccountLocalRecordingInventoryLegacy(input);
}

export interface OriginMoveOptions {
  location: Pick<Location, "hostname" | "pathname" | "search" | "hash">;
  opener?: boolean;
  countWork?: () => Promise<LocalRecordingWork>;
  canonicalReady?: () => Promise<boolean>;
  holdCookie?: (hold: boolean) => void;
}

export async function decideOriginMove({
  location, opener = false, countWork = countLocalOnlyRecordingWork, canonicalReady = canonicalServesThisBuild,
  holdCookie = setHoldCookie,
}: OriginMoveOptions): Promise<OriginMoveDecision> {
  if (!isLegacyOrigin(location)) return { kind: "stay" };
  const exemption = originMoveExemption(location, opener);
  if (exemption === "legacy") {
    holdCookie(true);
    return { kind: "stay" };
  }
  if (exemption !== null) return { kind: "stay" };
  let work: LocalRecordingWork;
  try {
    work = await countWork();
  } catch {
    work = UNKNOWN_WORK;
  }
  holdCookie(holdsOriginMove(work) || isOriginMoveDeferred());
  if (holdsOriginMove(work)) return { kind: "hold", work };
  const ready = await canonicalReady().catch(() => false);
  return ready ? { kind: "move", url: canonicalUrlFor(location) } : { kind: "stay" };
}

type Listenable = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export interface MoveWhenClearOptions {
  location?: Pick<Location, "hostname" | "pathname" | "search" | "hash" | "replace">;
  opener?: boolean;
  countWork?: () => Promise<LocalRecordingWork>;
  canonicalReady?: () => Promise<boolean>;
  upload?: () => UploadState | null;
  onPending?: (work: LocalRecordingWork) => void;
  intervalMs?: number;
  window?: Listenable;
  document?: Listenable & Pick<Document, "visibilityState">;
}

const LIVE_UPLOAD_STAGES: Record<UploadState["stage"], boolean> = {
  preparing: true, uploading: true, queued: true, transcribing: true, saving: true, saved: false, failed: false, elsewhere: false,
};

function answersStoredNow(): LocalRecordingWork | null {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return NO_LOCAL_WORK;
    return { ...NO_LOCAL_WORK, ...storedAnswerWork(storage, currentStorageAccountSpace()) };
  } catch (error) {
    console.warn("[originMove] Could not re-check stored answers; staying on this origin", error);
    return null;
  }
}

export function moveWhenClear(options: MoveWhenClearOptions = {}): () => void {
  const location = options.location ?? globalThis.location;
  const opener = options.opener ?? (globalThis.window?.opener != null);
  const count = options.countWork ?? (() => countLocalOnlyRecordingWork());
  const canonicalReady = options.canonicalReady ?? (() => canonicalServesThisBuild());
  const upload = options.upload ?? (async () => {
    const { uploadRunner } = await import("./audioUpload");
    return uploadRunner.snapshot();
  });
  const countWork = async (): Promise<LocalRecordingWork> => {
    const work = await count();
    const live = await upload();
    return live && (LIVE_UPLOAD_STAGES[live.stage] || live.audio.stage === "storing")
      ? { ...work, saving: Math.max(work.saving, 1) }
      : work;
  };
  const win = options.window ?? globalThis.window;
  const doc = options.document ?? globalThis.document;
  let stopped = false;
  let running = false;
  let again = false;
  let servedThisBuild = false;
  let polling = true;

  const buildServed = async () => {
    if (!servedThisBuild) servedThisBuild = await canonicalReady().catch(() => false);
    return servedThisBuild;
  };

  const check = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    again = false;
    try {
      const decision = await decideOriginMove({ location, opener, countWork, canonicalReady: async () => true });
      if (stopped) return;
      if (decision.kind === "stay") {
        stop();
        return;
      }
      if (decision.kind === "hold") {
        const { work } = decision;
        const shown = await buildServed();
        polling = work.saving !== 0 || holdsAnswers(work) || !shown;
        if (!stopped) options.onPending?.(shown ? work : NO_LOCAL_WORK);
        return;
      }
      polling = true;
      if (isOriginMoveDeferred() || !await canonicalReady().catch(() => false) || stopped || isOriginMoveDeferred()) {
        if (!stopped) options.onPending?.(NO_LOCAL_WORK);
        return;
      }
      const answers = answersStoredNow();
      if (answers === null || holdsAnswers(answers)) {
        setHoldCookie(true);
        options.onPending?.(answers ?? NO_LOCAL_WORK);
        return;
      }
      stop();
      clearMovedAnswers();
      location.replace(canonicalUrlFor(location));
    } finally {
      running = false;
      if (again) void check();
    }
  };
  const onVisible = () => { if (doc?.visibilityState !== "hidden") void check(); };
  const onCheck = () => { void check(); };
  const timer = setInterval(() => { if (polling) void check(); }, options.intervalMs ?? ORIGIN_MOVE_RECHECK_MS);
  doc?.addEventListener("visibilitychange", onVisible);
  win?.addEventListener("online", onCheck);
  const offDefer = onOriginMoveDeferralEnded(onCheck);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    doc?.removeEventListener("visibilitychange", onVisible);
    win?.removeEventListener("online", onCheck);
    offDefer();
  }
  void check();
  return stop;
}
