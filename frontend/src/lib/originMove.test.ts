import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import agentSetup from "./agent-setup.json";
import { UPLOAD_PENDING_STORAGE_KEY, type UploadState } from "./audioUpload";
import { SAME_TAB_CODE_PARAM, SAME_TAB_ERROR_PARAM } from "./connectors/googleOAuthReturn";
import { sameTabState } from "./connectors/googleOAuthSameTab";
import { popupOAuthState } from "./connectors/googleOAuthState";
import { createHeldResultStore } from "./voiceNotes/heldResults";
import type { LocalTranscript } from "./voiceNotes/nativeVoiceNotes";
import {
  adoptNote, deleteNote, markNoteSynced, RECORDING_NOTE_LOCAL_PREFIX, RECORDING_NOTES_DB, RECORDING_NOTES_STORE, saveNote,
} from "./voiceNotes/recordingNotes";
import {
  localStorageVoiceNoteHoldStore, localStorageVoiceNotePendingStore, localStorageVoiceNotePrivateChoiceStore,
} from "./voiceNotes/voiceNoteTranscription";
import { STORES } from "./voiceNotes/web/idb";
import { newIdbEnv } from "./voiceNotes/web/testing/idb";
import { memoryLocks, openWebStore, recordingFromSession, type WebStore } from "./voiceNotes/web/webStore";
import {
  CANONICAL_ORIGIN, CANONICAL_VERSION_URL, canonicalServesThisBuild, canonicalUrlFor, readAccountLocalRecordingInventory,
  countLocalOnlyRecordingWork, decideOriginMove, deferOriginMove, isLegacyOrigin, isOriginMoveDeferred, moveWhenClear,
  NO_LOCAL_WORK, originMoveExemption, type LocalRecordingWork,
} from "./originMove";

const legacy = { hostname: "tinycloud.chat", pathname: "/notes/abc", search: "?tab=all&x=1", hash: "#share=tc1.eyJhIjoxfQ" };
const none = NO_LOCAL_WORK;
/** A count of `patch` over nothing, with no account signed in. */
const counted = (patch: Partial<LocalRecordingWork>): LocalRecordingWork => ({ ...NO_LOCAL_WORK, ...patch });
/** The same with did:a signed in (`seededStore`). */
const signedInCount = (patch: Partial<LocalRecordingWork> = {}) => counted({ signedIn: true, ...patch });
const receipt = { sha256: "a".repeat(64), size: 4 };
const ready = async () => true;

function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    get length() { return map.size; },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

/** A web voice-note store with did:a signed in: its own recordings save by themselves. */
function seededStore() {
  const env = newIdbEnv();
  const open = async () => {
    const store = await openWebStore({ env, locks: memoryLocks(), now: () => 1_000_000, decodeCheck: null });
    const defaults = await store.getCaptureDefaults();
    if (defaults.accountDid !== "did:a") {
      await store.setCaptureDefaults({ ...defaults, accountDid: "did:a", transitionGen: defaults.transitionGen + 1 });
    }
    return store;
  };
  return { env, open, count: () => countLocalOnlyRecordingWork({ factory: env.factory, storage: null }) };
}

async function startRecording(store: WebStore, id: string, owner: string | null = "did:a") {
  await store.beginSession({
    id, startedAt: 1000, source: "in_app", owner, transitionGen: 0,
    options: { transcriber: "assemblyai", identifySpeakers: false },
    mimeType: "audio/webm;codecs=opus", input: null, maxDurationMs: 60 * 60 * 1000,
  });
  await store.appendChunk(id, Uint8Array.from([1, 2, 3, 4]), { audioMs: 1000, firstAudioAt: 1500 });
}

async function commit(store: WebStore, id: string) {
  const note = await store.commitSession(id, (session, size) => recordingFromSession(session, size, {
    endedAt: 9000, durationMs: session.audioMs, recovered: false, endedUnexpectedly: false, exitReason: null,
  }));
  return note!;
}

/** A recording whose row and verified audio are in the space: on its own it keeps nobody here. */
async function savedInSpace(store: WebStore, id: string) {
  await startRecording(store, id);
  const note = await commit(store, id);
  return store.updateLedger({ id, did: "did:a", rev: note.rev!, patch: {
    audio: { state: "saved", rowId: `row-${id}`, at: 2000, verifiedInSpace: receipt },
  } });
}

/** A recording saved to the space without its audio (web audio upload is off by default): the audio is only here. */
async function savedAudioHere(store: WebStore, id: string) {
  await startRecording(store, id);
  const note = await commit(store, id);
  return store.updateLedger({ id, did: "did:a", rev: note.rev!, patch: { audio: { state: "saved", rowId: `row-${id}`, at: 2000 } } });
}

/** The page's existing IndexedDB database `name`, with `rows` put into `store` (keyPath `keyPath`). */
async function seedDatabase(factory: IDBFactory, name: string, store: string, keyPath: string, rows: unknown[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(store, { keyPath });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    for (const row of rows) tx.objectStore(store).put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

describe("origin move", () => {
  test("canonical URL keeps the path, query and hash exactly", () => {
    expect(canonicalUrlFor(legacy)).toBe(`${CANONICAL_ORIGIN}/notes/abc?tab=all&x=1#share=tc1.eyJhIjoxfQ`);
    expect(canonicalUrlFor({ pathname: "/", search: "", hash: "" })).toBe(`${CANONICAL_ORIGIN}/`);
  });

  test("only the exact legacy hostname counts as legacy", () => {
    expect(isLegacyOrigin({ hostname: "tinycloud.chat" })).toBe(true);
    expect(isLegacyOrigin({ hostname: "www.tinycloud.chat" })).toBe(false);
    expect(isLegacyOrigin({ hostname: "home.tinycloud.xyz" })).toBe(true);
  });

  test("a non-legacy host stays without reading storage", async () => {
    let reads = 0;
    const countWork = async () => { reads++; return none; };
    expect(await decideOriginMove({ location: { ...legacy, hostname: "tinycloud.one" }, countWork })).toEqual({ kind: "stay" });
    expect(await decideOriginMove({ location: { ...legacy, hostname: "localhost" }, countWork })).toEqual({ kind: "stay" });
    expect(reads).toBe(0);
  });

  test("a legacy host with no voice-note database moves, and the check creates no database", async () => {
    const env = newIdbEnv();
    expect(await decideOriginMove({ location: legacy, canonicalReady: ready,
      countWork: () => countLocalOnlyRecordingWork({ factory: env.factory, storage: null }) }))
      .toEqual({ kind: "move", url: canonicalUrlFor(legacy) });
    expect(await env.factory.databases()).toEqual([]);
  });

  test("without databases() the probe aborts its upgrade, so webStore still creates its schema", async () => {
    const env = newIdbEnv();
    const factory = env.factory;
    const noListing = { open: factory.open.bind(factory), deleteDatabase: factory.deleteDatabase.bind(factory),
      cmp: factory.cmp.bind(factory) } as unknown as IDBFactory;
    expect(await countLocalOnlyRecordingWork({ factory: noListing, storage: null })).toEqual(none);
    expect(await factory.databases()).toEqual([]);
    const store = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    await startRecording(store, "rec");
    expect(await countLocalOnlyRecordingWork({ factory: noListing, storage: null })).toEqual(counted({ saving: 1 }));
    store.close();
  });

  test("a pending recording holds the move until its row and verified audio are in the space", async () => {
    const { open, count } = seededStore();
    const store = await open();
    await startRecording(store, "rec");
    const decide = () => decideOriginMove({ location: legacy, countWork: count, canonicalReady: ready });
    expect(await decide()).toEqual({ kind: "hold", work: signedInCount({ saving: 1 }) });

    const note = await commit(store, "rec");
    expect(await decide()).toEqual({ kind: "hold", work: signedInCount({ saving: 1 }) });

    const { rev } = await store.updateLedger({ id: "rec", did: "did:a", rev: note.rev!, patch: {
      audio: { state: "saved", rowId: "row-1", at: 2000 },
    } });
    // Saved without uploading the audio (web audio upload is off by default): the audio is only here.
    expect(await decide()).toEqual({ kind: "hold", work: signedInCount({ localAudio: ["rec"] }) });

    await store.updateLedger({ id: "rec", did: "did:a", rev, patch: {
      audio: { state: "saved", rowId: "row-1", at: 2000, verifiedInSpace: receipt },
    } });
    expect(await decide()).toEqual({ kind: "move", url: canonicalUrlFor(legacy) });
    store.close();
  });

  test("a pending outbox entry holds the move until it completes", async () => {
    const { open, count } = seededStore();
    const store = await open();
    await store.beginRemoteOp({ id: "gone", did: "did:a", opId: "op1", provider: "assemblyai", mode: "hosted",
      kind: "hosted_create", fingerprint: "fp", startedAt: 1 });
    expect(await count()).toEqual(signedInCount({ saving: 1 }));
    await store.completeOutbox({ entryId: "gone:op1", result: "done" });
    expect(await count()).toEqual(signedInCount());
    store.close();
  });

  test("an unsaved Upload-sheet job holds the move; saved and discarded jobs do not", async () => {
    const job = (extra: object) => JSON.stringify({ engine: "private-cloud", meetingId: "m", attemptId: "a", jobId: null,
      diarize: false, file: { name: "f.m4a", type: "audio/mp4", size: 4, lastModified: 1 }, owner: "did:a", saved: false, ...extra });
    const storage = memoryStorage({
      [`${UPLOAD_PENDING_STORAGE_KEY}:did:a`]: job({}),
      [`${UPLOAD_PENDING_STORAGE_KEY}:did:b`]: job({ saved: true }),
      [`${UPLOAD_PENDING_STORAGE_KEY}:did:c`]: job({ discarding: true }),
      [`${UPLOAD_PENDING_STORAGE_KEY}:did:d`]: "{not json",
      "exo.other": job({}),
    });
    const countWork = () => countLocalOnlyRecordingWork({ factory: null, storage });
    expect(await countWork()).toEqual(counted({ saving: 1 }));
    expect(await decideOriginMove({ location: legacy, countWork })).toEqual({ kind: "hold", work: counted({ saving: 1 }) });
  });

  test("an unreadable store or failing count blocks the move", async () => {
    const broken = { databases: async () => { throw new Error("denied"); } } as unknown as IDBFactory;
    expect(await countLocalOnlyRecordingWork({ factory: broken, storage: null })).toEqual(counted({ saving: Number.POSITIVE_INFINITY }));
    expect(await decideOriginMove({ location: legacy, countWork: async () => { throw new Error("x"); } }))
      .toEqual({ kind: "hold", work: counted({ saving: Number.POSITIVE_INFINITY }) });
  });

  /** Records what moveWhenClear reports (a notice's count, or the move); `reported(n)` waits for the n-th report. */
  function watcher() {
    const replaced: string[] = [];
    const seen: LocalRecordingWork[] = [];
    let waiters: { count: number; resolve: () => void }[] = [];
    const total = () => replaced.length + seen.length;
    const report = () => {
      for (const waiter of waiters) if (total() >= waiter.count) waiter.resolve();
      waiters = waiters.filter((waiter) => total() < waiter.count);
    };
    return {
      replaced, seen,
      reported: (count: number) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        waiters.push({ count, resolve });
        report();
        return promise;
      },
      location: { ...legacy, replace: (url: string) => { replaced.push(url); report(); } },
      onPending: (work: LocalRecordingWork) => { seen.push(work); report(); },
      window: new EventTarget(),
      document: Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState }),
      opener: false,
    };
  }

  test("moveWhenClear checks at once, re-checks on online and visibility, and moves to the URL of the location at move time", async () => {
    const w = watcher();
    let work: LocalRecordingWork = counted({ saving: 1 });
    let checks = 0;
    const stop = moveWhenClear({ location: w.location, window: w.window, document: w.document, onPending: w.onPending,
      opener: w.opener, canonicalReady: ready, upload: () => null, countWork: async () => { checks++; return work; } });
    await w.reported(1);
    expect(w.seen).toEqual([counted({ saving: 1 })]);
    w.window.dispatchEvent(new Event("online"));
    await w.reported(2);
    expect(w.seen).toHaveLength(2);
    expect(w.replaced).toEqual([]);

    work = none;
    w.location.pathname = "/later";
    w.location.hash = "";
    w.document.dispatchEvent(new Event("visibilitychange"));
    await w.reported(3);
    expect(w.replaced).toEqual([`${CANONICAL_ORIGIN}/later?tab=all&x=1`]);
    w.window.dispatchEvent(new Event("online"));
    expect(checks).toBe(3);
    stop();
  });

  test("moveWhenClear never moves while this tab runs an upload", async () => {
    const w = watcher();
    let live: UploadState | null = { engine: "private-cloud", fileName: "f.m4a", stage: "transcribing", uploadPct: null,
      detail: null, audio: { stage: "stored", pct: null }, error: null, savedTitle: null, cleanupPending: false };
    const stop = moveWhenClear({ location: w.location, window: w.window, document: w.document, onPending: w.onPending,
      opener: w.opener, canonicalReady: ready, upload: () => live, countWork: async () => none });
    await w.reported(1);
    expect(w.seen).toEqual([counted({ saving: 1 })]);

    live = { ...live!, stage: "saved", audio: { stage: "storing", pct: 50 } };
    w.window.dispatchEvent(new Event("online"));
    await w.reported(2);
    expect(w.seen).toEqual([counted({ saving: 1 }), counted({ saving: 1 })]);
    expect(w.replaced).toEqual([]);

    live = { ...live, audio: { stage: "stored", pct: null } };
    w.window.dispatchEvent(new Event("online"));
    await w.reported(3);
    expect(w.replaced).toEqual([canonicalUrlFor(legacy)]);
    stop();
  });

  test("moveWhenClear re-checks every 30 s while something is saving, not while only audio kept here holds the visitor", async () => {
    jest.useFakeTimers();
    try {
      const w = watcher();
      let work: LocalRecordingWork = counted({ saving: 1 });
      let checks = 0;
      const stop = moveWhenClear({ location: w.location, window: w.window, document: w.document, onPending: w.onPending,
        opener: w.opener, canonicalReady: ready, upload: () => null, countWork: async () => { checks++; return work; } });
      await w.reported(1);
      jest.advanceTimersByTime(29_999);
      expect(checks).toBe(1);
      jest.advanceTimersByTime(1);
      await w.reported(2);
      expect(checks).toBe(2);

      // Only recordings that do not save by themselves: the visitor stays, so the timer stops reading storage; events still re-check.
      work = counted({ localAudio: ["a", "b"], unclaimed: 1, otherAccount: 1 });
      jest.advanceTimersByTime(30_000);
      await w.reported(3);
      expect(w.seen.at(-1)).toEqual(counted({ localAudio: ["a", "b"], unclaimed: 1, otherAccount: 1 }));
      jest.advanceTimersByTime(120_000);
      expect(checks).toBe(3);
      work = counted({ saving: 1, localAudio: ["a", "b"] });
      w.window.dispatchEvent(new Event("online"));
      await w.reported(4);
      jest.advanceTimersByTime(30_000);
      await w.reported(5);
      expect(checks).toBe(5);

      stop();
      jest.advanceTimersByTime(60_000);
      w.window.dispatchEvent(new Event("online"));
      expect(checks).toBe(5);
      expect(w.replaced).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("an old-origin same-tab Google return stays, so its page can read its verifier; ordinary URLs still move", async () => {
    let reads = 0;
    const countWork = async () => { reads++; return none; };
    const decide = (search: string, pathname = "/chat/connectors") =>
      decideOriginMove({ location: { ...legacy, pathname, search, hash: "" }, countWork, canonicalReady: ready });
    const tab = sameTabState("/chat/connectors", "n".repeat(24), null);
    expect(tab.startsWith("tab.")).toBe(true);
    for (const search of [
      `?${new URLSearchParams({ state: tab, [SAME_TAB_CODE_PARAM]: "code" })}`,
      `?${new URLSearchParams({ state: tab, [SAME_TAB_ERROR_PARAM]: "not_completed" })}`,
      `?${new URLSearchParams({ state: sameTabState("/chat", "n".repeat(24), "home"), [SAME_TAB_CODE_PARAM]: "code" })}`,
    ]) {
      expect(originMoveExemption({ pathname: "/chat/connectors", search }, false)).toBe("oauth-return");
      expect(await decide(search)).toEqual({ kind: "stay" });
    }
    expect(reads).toBe(0);
    // A started flow's state without the backend's return markers, or a popup state (its return is the backend's
    // own /callback page, never this app), is an ordinary URL.
    for (const search of [`?state=${tab}`, `?${new URLSearchParams({ state: popupOAuthState("n".repeat(24), null), code: "c" })}`, "?tab=all"]) {
      expect(originMoveExemption({ pathname: "/chat", search }, false)).toBeNull();
      expect((await decide(search)).kind).toBe("move");
    }
  });

  test("a popup window stays where its opener can hear it", async () => {
    let reads = 0;
    const countWork = async () => { reads++; return none; };
    expect(await decideOriginMove({ location: legacy, opener: true, canonicalReady: ready, countWork })).toEqual({ kind: "stay" });
    expect(originMoveExemption(legacy, true)).toBe("popup");
    expect(reads).toBe(0);
  });

  test("the published /agents setup page and tarball links are never moved", async () => {
    const published = [
      agentSetup.setupUrl,
      ...readFileSync(new URL("../../public/agents/setup.md", import.meta.url), "utf8").match(/https:\/\/tinycloud\.one\/agents\/\S+/g)!,
    ].map((url) => new URL(url));
    expect(published.length).toBeGreaterThan(1);
    expect(published.some((url) => url.pathname.endsWith(".tgz"))).toBe(true);
    for (const url of [...published, new URL("https://tinycloud.chat/agents"), new URL("https://tinycloud.chat/agents/setup.md")]) {
      expect(url.hostname).toBe(published.includes(url) ? "tinycloud.one" : "tinycloud.chat");
      expect(originMoveExemption(url, false)).toBe("agents");
      expect(await decideOriginMove({ location: url, canonicalReady: ready, countWork: async () => none })).toEqual({ kind: "stay" });
    }
    for (const pathname of ["/agentsx", "/chat/agents"]) expect(originMoveExemption({ pathname, search: "" }, false)).toBeNull();
  });

  test("the move waits until tinycloud.one serves this build", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const serving = (body: unknown, status = 200) => async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status });
    };
    const check = (fetch: unknown, commit: string | null = "abc123") =>
      canonicalServesThisBuild({ fetch: fetch as typeof globalThis.fetch, commit, timeoutMs: 20 });
    expect(await check(serving({ commit: "abc123" }))).toBe(true);
    expect(calls[0]).toMatchObject({ url: CANONICAL_VERSION_URL, init: { cache: "no-store", credentials: "omit" } });
    expect(await check(serving({ commit: "older" }))).toBe(false);
    expect(await check(serving({}))).toBe(false);
    expect(await check(serving({ commit: "abc123" }, 404))).toBe(false);
    expect(await check(async () => { throw new TypeError("Failed to fetch"); })).toBe(false);
    expect(await check(async () => new Response("<!doctype html>"))).toBe(false);
    // Never answers: the timeout aborts it.
    expect(await check((_url: string, init: RequestInit) => new Promise((_resolve, reject) =>
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))))).toBe(false);
    const before = calls.length;
    expect(await check(serving({ commit: null }), null)).toBe(false);
    expect(calls.length).toBe(before);

    // Nothing local is left, yet the visitor stays (no notice) until the canonical origin serves this build.
    expect(await decideOriginMove({ location: legacy, countWork: async () => none, canonicalReady: async () => false }))
      .toEqual({ kind: "stay" });
    expect(await decideOriginMove({ location: legacy, countWork: async () => none, canonicalReady: async () => { throw new Error("x"); } }))
      .toEqual({ kind: "stay" });
    let asked = 0;
    expect(await decideOriginMove({ location: legacy, countWork: async () => counted({ saving: 1 }),
      canonicalReady: async () => { asked++; return true; } })).toEqual({ kind: "hold", work: counted({ saving: 1 }) });
    expect(asked).toBe(0);
  });

  test("a held page shows no notice until tinycloud.one serves this build, and clears it while the move is blocked", async () => {
    const w = watcher();
    let servesThisBuild = false;
    let work: LocalRecordingWork = counted({ saving: 1 });
    const stop = moveWhenClear({ location: w.location, window: w.window, document: w.document, onPending: w.onPending,
      opener: false, upload: () => null, countWork: async () => work, canonicalReady: async () => servesThisBuild });
    // Between the deploy and the domain move the notice would promise a move that cannot happen yet.
    await w.reported(1);
    w.window.dispatchEvent(new Event("online"));
    await w.reported(2);
    expect(w.seen).toEqual([none, none]);

    servesThisBuild = true;
    w.window.dispatchEvent(new Event("online"));
    await w.reported(3);
    expect(w.seen.at(-1)).toEqual(counted({ saving: 1 }));

    // Saved, but the build check fails this time: no stale count is left on screen, and no move.
    servesThisBuild = false;
    work = none;
    w.window.dispatchEvent(new Event("online"));
    await w.reported(4);
    expect(w.seen.at(-1)).toEqual(none);
    expect(w.replaced).toEqual([]);

    servesThisBuild = true;
    w.window.dispatchEvent(new Event("online"));
    await w.reported(5);
    expect(w.replaced).toEqual([canonicalUrlFor(legacy)]);
    stop();
  });

  test("a held page never moves while something defers it, clears its count, and moves once the last deferral ends", async () => {
    const w = watcher();
    let work: LocalRecordingWork = counted({ saving: 1 });
    const stop = moveWhenClear({ location: w.location, window: w.window, document: w.document, onPending: w.onPending,
      opener: false, upload: () => null, countWork: async () => work, canonicalReady: ready });
    await w.reported(1);
    expect(w.seen).toEqual([counted({ saving: 1 })]);

    const chatDraft = deferOriginMove();
    const noteEdit = deferOriginMove();
    expect(isOriginMoveDeferred()).toBe(true);
    work = none;
    w.window.dispatchEvent(new Event("online"));
    await w.reported(2);
    expect(w.seen.at(-1)).toEqual(none);
    expect(w.replaced).toEqual([]);
    chatDraft();
    chatDraft();
    expect(isOriginMoveDeferred()).toBe(true);

    // The last release is enough: nothing else is dispatched.
    noteEdit();
    await w.reported(3);
    expect(isOriginMoveDeferred()).toBe(false);
    expect(w.replaced).toEqual([canonicalUrlFor(legacy)]);
    stop();
  });

  test("every build publishes version.json, and tinycloud.one lets both legacy hosts read it uncached", () => {
    const vite = readFileSync(new URL("../../vite.config.ts", import.meta.url), "utf8");
    const plugin = vite.slice(vite.indexOf('name: "tinychat-version-json"'));
    expect(plugin).toContain('fileName: "version.json"');
    expect(plugin).toContain("JSON.stringify({ commit: exoBuildInfo.commit ?? null })");
    expect(vite).toContain("__EXO_BUILD_INFO__: JSON.stringify({ ...exoBuildInfo,");
    expect(new URL(CANONICAL_VERSION_URL).pathname).toBe("/version.json");
    const headers = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8");
    const rule = headers.slice(headers.indexOf("\n/version.json\n") + 1).split(/\n(?=\S)/)[0]!;
    expect(rule).toContain("Cache-Control: no-store");
    expect(rule).toContain(`Access-Control-Allow-Origin: *`);
  });

  test("a held transcript holds the move even when the note's audio is in the space, for every account", async () => {
    const { env, open, count } = seededStore();
    const store = await open();
    await savedInSpace(store, "note-a");
    expect(await count()).toEqual(signedInCount());
    const hold = (did: string, sourceId: string) => createHeldResultStore(did, { env, isSignedIn: async () => true }).hold({
      version: 1, did, spaceId: "space-a", sourceId, engine: "private-cloud",
      transcript: { rev: 2, sentences: [{ index: 0, text: "only here", speaker_name: "Speaker 1", start_time: 0, end_time: 1 }],
        metadata: {}, speakers: [] },
      provider: null, intent: { kind: "unknown" },
    });
    await hold("did:a", "note-a");
    expect(await count()).toEqual(signedInCount({ saving: 1 }));
    // Another account's row (its sign-out clears it, heldResults.ts `clearHeldResultsForSignOut`, unless that failed) counts too.
    await hold("did:b", "note-b");
    expect(await count()).toEqual(signedInCount({ saving: 2 }));
    store.close();
  });

  test("a transcript made in this browser holds the move until the ledger records it saved", async () => {
    const { open, count, env } = seededStore();
    const inventory = () => readAccountLocalRecordingInventory({ did: "did:a", factory: env.factory, storage: null });
    const store = await open();
    const { rev } = await savedInSpace(store, "note-a");
    const transcript: LocalTranscript = { version: 2, noteId: "note-a", transcriber: "on-device", rev: 1,
      engine: "whispercpp", model: null, language: "en", outcome: "transcribed", diarized: false,
      segments: [{ start: 0, end: 1000, text: "only here", speaker: null }] };
    await store.putTranscript({ id: "note-a", transcript });
    expect(await count()).toEqual(signedInCount({ saving: 1 }));
    expect(await inventory()).toMatchObject({ uncheckedWork: true, recordingIds: [] });
    await store.updateLedger({ id: "note-a", did: "did:a", rev, patch: { transcriptSync: { state: "saved", rev: 1, at: 3000 } } });
    expect(await count()).toEqual(signedInCount());
    expect(await inventory()).toMatchObject({ uncheckedWork: false, recordingIds: [] });
    // A hosted transcript is held through its remote op instead (localWork.ts), so the copy alone keeps nobody here.
    await store.putTranscript({ id: "note-a", transcript: { ...transcript, transcriber: "assemblyai", engine: "assemblyai", rev: 2 } });
    expect(await count()).toEqual(signedInCount());
    store.close();
  });

  test.each([
    [STORES.sessions, "id", { id: "same-note", owner: "did:a" }],
    [STORES.quarantine, "id", { id: "same-note", session: { owner: "did:a" } }],
    [STORES.outbox, "entryId", { entryId: "same-note:resume", did: "did:a", state: "pending" }],
  ] as const)("checks owned work in %s without inventing an audio ID", async (store, keyPath, work) => {
    const { factory } = newIdbEnv();
    await seedDatabase(factory, "exo-voice-notes", store, keyPath, [work]);
    const read = (did: string) => readAccountLocalRecordingInventory({ did, factory, storage: null });
    expect(await read("did:a")).toMatchObject({ uncheckedWork: true, ids: ["same-note"], recordingIds: [] });
    expect(await read("did:b")).toMatchObject({ uncheckedWork: false, ids: [], recordingIds: [] });
  });

  test("an unsynced modification on retained audio is still work, not a second recording", async () => {
    const { env, open } = seededStore();
    const store = await open();
    await savedAudioHere(store, "same-note");
    store.close();
    const row = { recordingId: "same-note", md: "Unsent annotation", revision: 2, syncedRevision: 1 };
    const storage = memoryStorage({
      [`${RECORDING_NOTE_LOCAL_PREFIX}${JSON.stringify(["did:a", "same-note"])}`]: JSON.stringify(row),
    });
    const read = (did: string) => readAccountLocalRecordingInventory({ did, factory: env.factory, storage });
    expect(await read("did:a")).toMatchObject({ uncheckedWork: true, count: 1, recordingIds: ["same-note"] });
    expect(await read("did:b")).toMatchObject({ uncheckedWork: false, count: 0, recordingIds: [] });
  });

  describe("note Markdown", () => {
    let previous: PropertyDescriptor | undefined;
    let storage = memoryStorage();
    beforeEach(() => {
      storage = memoryStorage();
      previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    });
    afterEach(() => {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    });

    test("an edit holds the move until the space acknowledges its revision, for every account and unclaimed", async () => {
      expect(typeof indexedDB).toBe("undefined"); // recordingNotes.ts keeps notes in localStorage here.
      const count = () => countLocalOnlyRecordingWork({ factory: null, storage });
      const typed = await saveNote("note-1", "typed while recording", { owner: "did:a" });
      expect(await count()).toEqual(counted({ saving: 1 }));
      await markNoteSynced("note-1", "did:a", typed.revision);
      expect(await count()).toEqual(none);
      const edited = await saveNote("note-1", "edited after the sync", { owner: "did:a" });
      expect(await count()).toEqual(counted({ saving: 1 }));
      // An acknowledgement of an older revision never covers the newer edit.
      await markNoteSynced("note-1", "did:a", typed.revision);
      expect(await count()).toEqual(counted({ saving: 1 }));
      await markNoteSynced("note-1", "did:a", edited.revision);
      expect(await count()).toEqual(none);

      // Another account's text and a signed-out recording's text are kept for them, so they count too.
      await saveNote("note-b", "the other account's edit", { owner: "did:b" });
      await saveNote("note-unclaimed", "typed while signed out", { owner: null });
      await saveNote("note-empty", "   ", { owner: "did:a" });
      expect(await count()).toEqual(counted({ saving: 2 }));

      // The same records in IndexedDB (the browser's normal store) count the same way.
      const env = newIdbEnv();
      const rows = [...Array(storage.length).keys()].map((i) => storage.key(i)!).filter((key) => key.startsWith(RECORDING_NOTE_LOCAL_PREFIX))
        .map((key) => ({ ...JSON.parse(storage.getItem(key)!) as object, storageId: key.slice(RECORDING_NOTE_LOCAL_PREFIX.length) }));
      expect(rows).toHaveLength(4);
      await seedDatabase(env.factory, RECORDING_NOTES_DB, RECORDING_NOTES_STORE, "storageId", rows);
      expect(await countLocalOnlyRecordingWork({ factory: env.factory, storage: null })).toEqual(counted({ saving: 2 }));
    });

    test("a note adopted from the space keeps nobody here; an unsynced local edit stays counted through an adopt", async () => {
      // #638's real adoptNote (recordingNotes.ts): the adopted copy is stored with its revision acknowledged.
      const count = () => countLocalOnlyRecordingWork({ factory: null, storage });
      const at = "2026-11-01T00:00:00.000Z";
      const remote = (recordingId: string, savedEditAt: string | null = null) =>
        ({ recordingId, md: "from another device", moments: [], createdAt: at, editedAt: savedEditAt ?? at, savedEditAt, revision: 3 });
      await adoptNote(remote("remote-1"), "did:a");
      await adoptNote(remote("remote-unclaimed"), null);
      expect(await count()).toEqual(none);
      await saveNote("remote-1", "edited here", { owner: "did:a" });
      expect(await count()).toEqual(counted({ saving: 1 }));

      // A local edit made before the space copy arrives is not covered by adopting that copy, even when the
      // space's saved-edit time is newer and gets taken over.
      await saveNote("local-first", "typed here first", { owner: "did:a" });
      await adoptNote(remote("local-first", "2026-11-02T00:00:00.000Z"), "did:a");
      expect(await count()).toEqual(counted({ saving: 2 }));
    });

    test("a discarded note keeps nobody here", async () => {
      const count = () => countLocalOnlyRecordingWork({ factory: null, storage });
      await saveNote("gone-1", "typed", { owner: "did:a" });
      expect(await count()).toEqual(counted({ saving: 1 }));
      await deleteNote("gone-1", "did:a");
      expect(await count()).toEqual(none);
    });

    test("an id-only note from before account binding counts only while its recording is here to re-sync it", async () => {
      const at = "2026-11-01T00:00:00.000Z";
      const legacyNote = (recordingId: string) => ({ recordingId, storageId: recordingId, md: "old", createdAt: at, editedAt: at,
        savedEditAt: null, revision: 1 });
      const { env, open } = seededStore();
      const store = await open();
      await savedInSpace(store, "local-1");
      await seedDatabase(env.factory, RECORDING_NOTES_DB, RECORDING_NOTES_STORE, "storageId",
        [legacyNote("local-1"), legacyNote("elsewhere-1")]);
      expect(await countLocalOnlyRecordingWork({ factory: env.factory, storage: null })).toEqual(signedInCount({ saving: 1 }));
      store.close();
    });

    test("a note in the v1 layout (keyed on recordingId, no storageId) still counts while its recording is here", async () => {
      const at = "2026-11-01T00:00:00.000Z";
      const v1Note = (recordingId: string) => ({ recordingId, md: "old", createdAt: at, editedAt: at, savedEditAt: null, revision: 1 });
      const { env, open } = seededStore();
      const store = await open();
      await savedInSpace(store, "local-1");
      await seedDatabase(env.factory, RECORDING_NOTES_DB, RECORDING_NOTES_STORE, "recordingId",
        [v1Note("local-1"), v1Note("elsewhere-1")]);
      expect(await countLocalOnlyRecordingWork({ factory: env.factory, storage: null })).toEqual(signedInCount({ saving: 1 }));
      store.close();
    });
  });

  test("recordings that are unclaimed or bound to an account not signed in here keep the visitor, each under its own reason", async () => {
    const { open, count } = seededStore();
    const store = await open();
    await startRecording(store, "mine");
    await commit(store, "mine");
    await startRecording(store, "unclaimed", null);
    await commit(store, "unclaimed");
    await startRecording(store, "theirs", "did:b");
    await commit(store, "theirs");
    // A live capture is saving whoever owns it.
    await startRecording(store, "live", null);
    expect(await count()).toEqual(signedInCount({ saving: 2, unclaimed: 1, otherAccount: 1 }));

    // Signed out: did:a's recording is kept for did:a, so it no longer saves by itself here.
    const defaults = await store.getCaptureDefaults();
    await store.setCaptureDefaults({ ...defaults, accountDid: null, transitionGen: defaults.transitionGen + 1 });
    expect(await count()).toEqual(counted({ saving: 1, unclaimed: 1, otherAccount: 2 }));
    store.close();
  });

  test("audio only in this browser counts this account's recordings by id, and nobody else's", async () => {
    const { open, count } = seededStore();
    const store = await open();
    await savedAudioHere(store, "audio-1");
    expect(await count()).toEqual(signedInCount({ localAudio: ["audio-1"] }));
    await savedAudioHere(store, "audio-2");
    expect(await count()).toEqual(signedInCount({ localAudio: ["audio-1", "audio-2"] }));
    // Signed out, the same recordings are another account's: they need that account, not an upload from here.
    const defaults = await store.getCaptureDefaults();
    await store.setCaptureDefaults({ ...defaults, accountDid: null, transitionGen: defaults.transitionGen + 1 });
    expect(await count()).toEqual(counted({ otherAccount: 2 }));
    // Signed in as someone else, too.
    await store.setCaptureDefaults({ ...defaults, accountDid: "did:c", transitionGen: defaults.transitionGen + 2 });
    expect(await count()).toEqual(signedInCount({ otherAccount: 2 }));
    store.close();
  });

  test("mixed reasons: each recording counts once, saving first, then by owner", async () => {
    const { env, open, count } = seededStore();
    const store = await open();
    await savedAudioHere(store, "audio-1");
    await savedAudioHere(store, "audio-2");
    // Audio only here, and a transcript still on its way: it saves by itself, so it is saving, not audio.
    const { rev } = await savedAudioHere(store, "audio-saving");
    await store.putTranscript({ id: "audio-saving", transcript: { version: 2, noteId: "audio-saving", transcriber: "on-device", rev: 1,
      engine: "whispercpp", model: null, language: "en", outcome: "transcribed", diarized: false,
      segments: [{ start: 0, end: 1000, text: "only here", speaker: null }] } });
    // Unclaimed, with a held transcript as well: still one unclaimed recording, never saving.
    await startRecording(store, "unclaimed", null);
    await commit(store, "unclaimed");
    await startRecording(store, "theirs", "did:b");
    await commit(store, "theirs");
    await createHeldResultStore("did:b", { env, isSignedIn: async () => true }).hold({
      version: 1, did: "did:b", spaceId: "space-b", sourceId: "theirs", engine: "private-cloud",
      transcript: { rev: 2, sentences: [{ index: 0, text: "theirs", speaker_name: "Speaker 1", start_time: 0, end_time: 1 }],
        metadata: {}, speakers: [] },
      provider: null, intent: { kind: "unknown" },
    });
    expect(await count()).toEqual(signedInCount({ saving: 1, localAudio: ["audio-1", "audio-2"], unclaimed: 1, otherAccount: 1 }));
    expect(await decideOriginMove({ location: legacy, countWork: count, canonicalReady: ready })).toEqual({
      kind: "hold", work: signedInCount({ saving: 1, localAudio: ["audio-1", "audio-2"], unclaimed: 1, otherAccount: 1 }),
    });

    // Once the transcript is saved, only the audio is left of it.
    await store.updateLedger({ id: "audio-saving", did: "did:a", rev, patch: { transcriptSync: { state: "saved", rev: 1, at: 3000 } } });
    expect(await count()).toEqual(signedInCount({ localAudio: ["audio-1", "audio-2", "audio-saving"], unclaimed: 1, otherAccount: 1 }));
    store.close();
  });

  test("any one held reason alone holds the move", async () => {
    for (const work of [counted({ localAudio: ["a"] }), counted({ unclaimed: 1 }), counted({ otherAccount: 1 }), counted({ saving: 1 })]) {
      expect(await decideOriginMove({ location: legacy, countWork: async () => work, canonicalReady: ready })).toEqual({ kind: "hold", work });
    }
  });

  test("a Private transcription job holds the move until its transcript is in the space", async () => {
    const storage = memoryStorage();
    const jobs = localStorageVoiceNotePendingStore("did:a", storage);
    const count = () => countLocalOnlyRecordingWork({ factory: null, storage });
    jobs.write("running", { attemptId: "a1", transcriptionId: "t1" });
    expect(await count()).toEqual(counted({ saving: 1 }));
    const held = { rev: 1, sentences: [{ index: 0, text: "only here", speaker_name: "Speaker 1", start_time: 0, end_time: 1 }],
      speakers: ["Speaker 1"], metadata: {} };
    jobs.write("held", { attemptId: "a2", transcriptionId: "t2", held, failure: "transcript_save_failed" });
    jobs.write("retrying", { attemptId: "a3", transcriptionId: null, failure: "offline" });
    jobs.write("failed", { attemptId: "a4", transcriptionId: "t4", failure: "transcription_failed" });
    localStorageVoiceNotePendingStore("did:b", storage).write("other-account", { attemptId: "b1", transcriptionId: null });
    expect(await count()).toEqual(counted({ saving: 4 }));
    jobs.clear("running");
    expect(await count()).toEqual(counted({ saving: 3 }));
  });

  test("markers whose underlying work is elsewhere hold nothing by themselves", async () => {
    // A Private choice, a shortcut hold and a pending-save status name a note; the note and its job are what count.
    const storage = memoryStorage();
    expect(localStorageVoiceNotePrivateChoiceStore("did:a", storage).add("note-a")).toBe(true);
    localStorageVoiceNoteHoldStore("did:a", storage).write({ "note-a": "held", "note-b": "released" });
    const { env, open } = seededStore();
    const store = await open();
    await savedInSpace(store, "note-a");
    await seedDatabase(env.factory, "exo-pending-save-state", "notes", "key",
      [{ key: JSON.stringify(["did:a", "note-a"]), id: "note-a", failed: { kind: "offline", message: "Offline" } }]);
    expect(await countLocalOnlyRecordingWork({ factory: env.factory, storage })).toEqual(signedInCount());
    store.close();
  });

  test("reads unmigrated v1 exo-voice-notes plaintext rows without upgrading the schema", async () => {
    const env = newIdbEnv();
    const mkV1Note = (id: string, owner: string) => ({
      id,
      startedAt: 1000,
      durationMs: 1500,
      mimeType: "audio/webm",
      sizeBytes: 32,
      version: 2,
      rev: 1,
      owner,
      transitionGen: 1,
      source: "in_app",
      options: { transcriber: "assemblyai", identifySpeakers: false },
      input: null,
      spans: [],
      silencedMs: 0,
      silencedEvents: 0,
      noSignalMs: 0,
      wallMs: 1500,
      pausedMs: 0,
      firstAudioAt: 1100,
      captureStoppedAt: 2500,
      recovered: false,
      endedUnexpectedly: false,
      lastHeartbeatAt: 2500,
      exitReason: null,
      legacyImport: false,
      ownerUnknown: false,
      ledger: {
        spaceId: null,
        audio: { state: "pending", rowId: null, at: null },
        transcript: { state: "pending", outcome: null, reason: null, attempts: 0, nextAttemptAt: null },
        transcriptSync: { state: "pending", rev: 0, at: null },
        landed: { state: "none", eventId: null },
        remote: [],
      },
      stt: { state: "waiting_for_model", pack: null, engine: null, segmentsDone: 0, windowsDone: 0, error: null },
    });

    await new Promise<void>((resolve, reject) => {
      const open = env.factory.open("exo-voice-notes", 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore(STORES.kv, { keyPath: "key" });
        db.createObjectStore(STORES.sessions, { keyPath: "id" });
        db.createObjectStore(STORES.notes, { keyPath: "id" });
        db.createObjectStore(STORES.tombstones, { keyPath: "id" });
        db.createObjectStore(STORES.transcripts, { keyPath: "id" });
        db.createObjectStore(STORES.receipts, { keyPath: "key" });
        db.createObjectStore(STORES.outbox, { keyPath: "entryId" });
        db.createObjectStore(STORES.quarantine, { keyPath: "id" });
        db.createObjectStore(STORES.audioChunks, { keyPath: ["id", "offset"] });
        db.createObjectStore(STORES.audioMeta, { keyPath: "id" });
      };
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction([STORES.kv, STORES.notes, STORES.sessions], "readwrite");
        tx.objectStore(STORES.kv).put({
          key: "capture",
          status: "signed_in",
          defaults: { accountDid: "did:a", transitionGen: 1, transcriber: "assemblyai", identifySpeakers: false },
        });
        tx.objectStore(STORES.notes).put(mkV1Note("v1-note-a", "did:a"));
        tx.objectStore(STORES.notes).put(mkV1Note("v1-note-b", "did:b"));
        tx.objectStore(STORES.sessions).put({ id: "v1-session-a", owner: "did:a", startedAt: 3000 });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });

    expect(await countLocalOnlyRecordingWork({ factory: env.factory, storage: null }))
      .toEqual(signedInCount({ saving: 2, otherAccount: 1 }));
    expect((await readAccountLocalRecordingInventory({ did: "did:a", factory: env.factory, storage: null })).count).toBe(2);
    expect((await readAccountLocalRecordingInventory({ did: "did:b", factory: env.factory, storage: null })).count).toBe(1);

    const dbs = await env.factory.databases();
    expect(dbs.find((d) => d.name === "exo-voice-notes")?.version).toBe(1);
  });

  test("ignores non-envelope plaintext rows in a migrated v2 exo-voice-notes database", async () => {
    const { env, open, count } = seededStore();
    const store = await open();
    await startRecording(store, "sealed-a", "did:a");
    await commit(store, "sealed-a");
    store.close();

    await new Promise<void>((resolve, reject) => {
      const req = env.factory.open("exo-voice-notes", 2);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction([STORES.notes, STORES.sessions], "readwrite");
        tx.objectStore(STORES.notes).put({
          id: "plain-note",
          owner: "did:a",
          ledger: { audio: { state: "pending", rowId: null, at: null } },
        });
        tx.objectStore(STORES.sessions).put({ id: "plain-session", owner: "did:a", startedAt: 2000 });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    expect(await count()).toEqual(signedInCount({ saving: 1 }));
    expect((await readAccountLocalRecordingInventory({ did: "did:a", factory: env.factory, storage: null })).count).toBe(1);
  });

  test("enforces sealed envelopes whenever exo-voice-notes has version >= 2 or a keys store", async () => {
    // Case A: version === 1 with keys store present (hasKeys === true).
    const envWithKeys = newIdbEnv();
    await new Promise<void>((resolve, reject) => {
      const open = envWithKeys.factory.open("exo-voice-notes", 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore(STORES.keys, { keyPath: "id" });
        db.createObjectStore(STORES.kv, { keyPath: "key" });
        db.createObjectStore(STORES.notes, { keyPath: "id" });
        db.createObjectStore(STORES.sessions, { keyPath: "id" });
      };
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction([STORES.kv, STORES.notes, STORES.sessions], "readwrite");
        tx.objectStore(STORES.kv).put({ key: "capture", status: "signed_in", defaults: { accountDid: "did:a" } });
        tx.objectStore(STORES.notes).put({ id: "plain-note", owner: "did:a", ledger: { audio: { state: "pending" } } });
        tx.objectStore(STORES.sessions).put({ id: "plain-session", owner: "did:a" });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
    expect(await countLocalOnlyRecordingWork({ factory: envWithKeys.factory, storage: null })).toEqual(none);
    expect((await readAccountLocalRecordingInventory({ did: "did:a", factory: envWithKeys.factory, storage: null })).count).toBe(0);

    // Case B: version === 2 without a keys store (db.version >= 2).
    const envV2NoKeys = newIdbEnv();
    await new Promise<void>((resolve, reject) => {
      const open = envV2NoKeys.factory.open("exo-voice-notes", 2);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore(STORES.kv, { keyPath: "key" });
        db.createObjectStore(STORES.notes, { keyPath: "id" });
        db.createObjectStore(STORES.sessions, { keyPath: "id" });
      };
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction([STORES.kv, STORES.notes, STORES.sessions], "readwrite");
        tx.objectStore(STORES.kv).put({ key: "capture", status: "signed_in", defaults: { accountDid: "did:a" } });
        tx.objectStore(STORES.notes).put({ id: "plain-note", owner: "did:a", ledger: { audio: { state: "pending" } } });
        tx.objectStore(STORES.sessions).put({ id: "plain-session", owner: "did:a" });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
    expect(await countLocalOnlyRecordingWork({ factory: envV2NoKeys.factory, storage: null })).toEqual(none);
    expect((await readAccountLocalRecordingInventory({ did: "did:a", factory: envV2NoKeys.factory, storage: null })).count).toBe(0);
  });
});
