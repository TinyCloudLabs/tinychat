import { describe, expect, test } from "bun:test";
import { hmacHex, isSealedEnvelope, sealJsonPayload, type WebSealKeyRecord } from "@/lib/localFirst/webSeal";
import { openWebDb, STORES, WEB_SEAL_KEY_ID } from "./idb";
import { newIdbEnv } from "./testing/idb";
import { memoryLocks, openWebStore, recordingFromSession, unsealVoiceNotesStoreRow } from "./webStore";

const bytesOf = (len: number, seed = 7) => Uint8Array.from({ length: len }, (_, i) => (i * 19 + seed) & 255);

describe("exo-voice-notes sealing, migration, and revocation tombstones", () => {
  test("stores zero plaintext notes, transcripts, or audio chunks in raw IndexedDB", async () => {
    const env = newIdbEnv();
    const locks = memoryLocks();
    const store = await openWebStore({ env, locks, decodeCheck: null });
    const owner = "did:pkh:eip155:1:0xAliceSecret";
    await store.setCaptureDefaults({
      accountDid: owner,
      transitionGen: 1,
      transcriber: "on-device",
      identifySpeakers: false,
    });
    await store.beginSession({
      id: "note-sealed-1",
      startedAt: 1000,
      source: "in_app",
      owner,
      transitionGen: 1,
      options: { transcriber: "on-device", identifySpeakers: false },
      mimeType: "audio/webm;codecs=opus",
      input: null,
      maxDurationMs: 60_000,
    });
    const rawAudio = new TextEncoder().encode("SENSITIVE_PCM_MARKER_BYTES");
    await store.appendChunk("note-sealed-1", rawAudio, { audioMs: 1000, firstAudioAt: 1100 });
    await store.commitSession("note-sealed-1", (s, size) =>
      recordingFromSession(s, size, { endedAt: 3000, durationMs: 1000, recovered: false, endedUnexpectedly: false, exitReason: null }),
    );
    await store.putTranscript({
      id: "note-sealed-1",
      transcript: {
        version: 1,
        noteId: "note-sealed-1",
        transcriber: "on-device",
        rev: 1,
        engine: "test",
        model: null,
        language: "en",
        outcome: "transcribed",
        diarized: false,
        segments: [{ start: 0, end: 1000, text: "TOP_SECRET_TRANSCRIPT_PHRASE", speaker: null, timing: "exact" }],
        createdAt: "2026-12-17T00:00:00.000Z",
      },
    });
    store.close();

    const db = await openWebDb(env, "exo-voice-notes");
    try {
      const storeNames = [
        STORES.keys, STORES.kv, STORES.notes, STORES.transcripts, STORES.audioMeta, STORES.audioChunks,
      ];
      const dump = await new Promise<Record<string, unknown[]>>((resolve, reject) => {
        const tx = db.transaction(storeNames, "readonly");
        const out: Record<string, unknown[]> = {};
        for (const s of storeNames) {
          const req = tx.objectStore(s).getAll();
          req.onsuccess = () => { out[s] = req.result; };
        }
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error);
      });

      expect(dump[STORES.keys]).toHaveLength(1);
      const keyRow = dump[STORES.keys]![0] as { id: string; encKey: CryptoKey; macKey: CryptoKey };
      expect(keyRow.id).toBe(WEB_SEAL_KEY_ID);
      expect(keyRow.encKey.extractable).toBe(false);
      expect(keyRow.macKey.extractable).toBe(false);

      for (const s of [STORES.kv, STORES.notes, STORES.transcripts, STORES.audioMeta, STORES.audioChunks]) {
        expect(dump[s]!.length).toBeGreaterThan(0);
        for (const row of dump[s]! as { id?: string; key?: string; payload?: unknown }[]) {
          expect(isSealedEnvelope(row.payload)).toBe(true);
          expect(row.id).not.toBe("note-sealed-1");
          expect(row.key).not.toBe("capture");
        }
      }
      const dumpedText = JSON.stringify(dump);
      expect(dumpedText).not.toContain("TOP_SECRET_TRANSCRIPT_PHRASE");
      expect(dumpedText).not.toContain("SENSITIVE_PCM_MARKER_BYTES");
      expect(dumpedText).not.toContain("0xAliceSecret");
      expect(dumpedText).not.toContain("note-sealed-1");
    } finally {
      db.close();
    }
  });

  test("silently migrates a v1 plaintext database without losing unsaved recordings or audio", async () => {
    const env = newIdbEnv();
    const audio = bytesOf(64, 3);
    const owner = "did:pkh:eip155:1:0xLegacyOwner";

    await new Promise<void>((resolve, reject) => {
      const req = env.factory.open("exo-voice-notes", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("kv", { keyPath: "key" });
        db.createObjectStore("sessions", { keyPath: "id" });
        db.createObjectStore("notes", { keyPath: "id" });
        db.createObjectStore("tombstones", { keyPath: "id" });
        db.createObjectStore("transcripts", { keyPath: "id" });
        db.createObjectStore("receipts", { keyPath: "key" });
        db.createObjectStore("outbox", { keyPath: "entryId" });
        db.createObjectStore("quarantine", { keyPath: "id" });
        db.createObjectStore("audioChunks", { keyPath: ["id", "offset"] });
        db.createObjectStore("audioMeta", { keyPath: "id" });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(["kv", "notes", "audioMeta", "audioChunks"], "readwrite");
        tx.objectStore("kv").put({
          key: "capture",
          status: "signed_in",
          defaults: { accountDid: owner, transitionGen: 2, transcriber: "on-device", identifySpeakers: false },
        });
        tx.objectStore("notes").put({
          id: "v1-note",
          startedAt: 500,
          durationMs: 2000,
          mimeType: "audio/webm",
          sizeBytes: audio.byteLength,
          version: 2,
          rev: 1,
          owner,
          transitionGen: 2,
          source: "in_app",
          options: { transcriber: "on-device", identifySpeakers: false },
          input: null,
          spans: [],
          silencedMs: 0,
          silencedEvents: 0,
          noSignalMs: 0,
          wallMs: 2000,
          pausedMs: 0,
          firstAudioAt: 600,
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
        tx.objectStore("audioMeta").put({ id: "v1-note", size: audio.byteLength, finalized: true });
        tx.objectStore("audioChunks").put({ id: "v1-note", offset: 0, bytes: audio.slice().buffer });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const store = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    const listed = await store.listPending();
    expect(listed.recordings.map((r) => r.id)).toEqual(["v1-note"]);
    expect((await store.readNoteAudio("v1-note")).bytes).toEqual(audio);
    store.close();

    const db = await openWebDb(env, "exo-voice-notes");
    try {
      const { notesRows, metaRows, chunkRows } = await new Promise<{ notesRows: unknown[]; metaRows: unknown[]; chunkRows: unknown[] }>((resolve, reject) => {
        const tx = db.transaction([STORES.notes, STORES.audioMeta, STORES.audioChunks], "readonly");
        let notesRows: unknown[] = [];
        let metaRows: unknown[] = [];
        let chunkRows: unknown[] = [];
        tx.objectStore(STORES.notes).getAll().onsuccess = (e) => { notesRows = (e.target as IDBRequest).result; };
        tx.objectStore(STORES.audioMeta).getAll().onsuccess = (e) => { metaRows = (e.target as IDBRequest).result; };
        tx.objectStore(STORES.audioChunks).getAll().onsuccess = (e) => { chunkRows = (e.target as IDBRequest).result; };
        tx.oncomplete = () => resolve({ notesRows, metaRows, chunkRows });
        tx.onerror = () => reject(tx.error);
      });
      expect(notesRows).toHaveLength(1);
      expect((notesRows[0] as { id: string; payload: unknown }).id).not.toBe("v1-note");
      expect(isSealedEnvelope((notesRows[0] as { payload: unknown }).payload)).toBe(true);
      expect(metaRows).toHaveLength(1);
      expect((metaRows[0] as { id: string; payload: unknown }).id).not.toBe("v1-note");
      expect(isSealedEnvelope((metaRows[0] as { payload: unknown }).payload)).toBe(true);
      expect(chunkRows).toHaveLength(1);
      expect((chunkRows[0] as { id: string; payload: unknown }).id).not.toBe("v1-note");
      expect(isSealedEnvelope((chunkRows[0] as { payload: unknown }).payload)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("revocation keeps unsaved audio for same-account return, and tombstones & shreds on different account", async () => {
    const env = newIdbEnv();
    const store = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    const alice = "did:pkh:eip155:1:0xAlice";
    const bob = "did:pkh:eip155:1:0xBob";

    await store.setAccountState({ status: "signed_in", accountDid: alice, transitionGen: 1 });
    await store.beginSession({
      id: "alice-rec",
      startedAt: 1000,
      source: "in_app",
      owner: alice,
      transitionGen: 1,
      options: { transcriber: "on-device", identifySpeakers: false },
      mimeType: "audio/webm",
      input: null,
      maxDurationMs: 60_000,
    });
    await store.appendChunk("alice-rec", bytesOf(32, 9), { audioMs: 1000, firstAudioAt: 1000 });
    await store.commitSession("alice-rec", (s, size) =>
      recordingFromSession(s, size, { endedAt: 2000, durationMs: 1000, recovered: false, endedUnexpectedly: false, exitReason: null }),
    );

    // Revocation sign-out: Alice's unsaved recording stays sealed if Alice returns next.
    await store.setAccountState({ status: "signed_out", accountDid: null, transitionGen: 2, revoked: true });
    await store.setAccountState({ status: "signed_in", accountDid: alice, transitionGen: 3 });
    expect((await store.listPending()).recordings.map((r) => r.id)).toEqual(["alice-rec"]);
    expect((await store.readNoteAudio("alice-rec")).bytes).toEqual(bytesOf(32, 9));

    // Revoke Alice again, then Bob signs in -> Alice's recording is tombstoned and shredded.
    await store.setAccountState({ status: "signed_out", accountDid: null, transitionGen: 4, revoked: true });
    await store.setAccountState({ status: "signed_in", accountDid: bob, transitionGen: 5 });

    expect(await store.hasTombstone("alice-rec")).toBe(true);
    expect(await store.audio.size("alice-rec")).toBe(0);
    expect((await store.listPending()).recordings).toEqual([]);

    // Alice returning afterward sees nothing for alice-rec (tombstoned).
    await store.setAccountState({ status: "signed_in", accountDid: alice, transitionGen: 6 });
    expect((await store.listPending()).recordings).toEqual([]);
    await expect(store.readNoteAudio("alice-rec")).rejects.toMatchObject({ code: "tombstoned" });
    store.close();
  });

  test("single-account wipe atomically rotates seal key, removes mixed-case DIDs, and leaves 0 rows in audioChunks/audioMeta", async () => {
    const { request, transact } = await import("./idb");
    const env = newIdbEnv();
    const store = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    const mixedAlice = "did:pkh:eip155:1:0xAbCdEf1234567890AbCdEf1234567890AbCdEf12";
    const lowerAlice = mixedAlice.toLowerCase();

    await store.setAccountState({ status: "signed_in", accountDid: mixedAlice, transitionGen: 1 });
    await store.beginSession({
      id: "wipe-atomicity-rec",
      startedAt: 1000,
      source: "in_app",
      owner: mixedAlice,
      transitionGen: 1,
      options: { transcriber: "on-device", identifySpeakers: false },
      mimeType: "audio/webm",
      input: null,
      maxDurationMs: 60_000,
    });
    await store.appendChunk("wipe-atomicity-rec", bytesOf(64, 7), { audioMs: 1000, firstAudioAt: 1000 });
    await store.commitSession("wipe-atomicity-rec", (s, size) =>
      recordingFromSession(s, size, { endedAt: 2000, durationMs: 1000, recovered: false, endedUnexpectedly: false, exitReason: null }),
    );
    store.close();

    const dbBefore = await openWebDb(env, "exo-voice-notes");
    const beforeDump = await transact(dbBefore, [STORES.keys, STORES.audioChunks, STORES.audioMeta], "readonly", async (tx) => ({
      keyRow: await request(tx.objectStore(STORES.keys).get(WEB_SEAL_KEY_ID)) as { encKey?: CryptoKey } | undefined,
      chunkCount: (await request(tx.objectStore(STORES.audioChunks).getAll())).length,
      metaCount: (await request(tx.objectStore(STORES.audioMeta).getAll())).length,
    }));
    dbBefore.close();
    expect(beforeDump.keyRow?.encKey).toBeDefined();
    expect(beforeDump.chunkCount).toBeGreaterThan(0);
    expect(beforeDump.metaCount).toBeGreaterThan(0);

    const store2 = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    await store2.wipeAccountData(lowerAlice);
    store2.close();

    const dbAfter = await openWebDb(env, "exo-voice-notes");
    const afterDump = await transact(dbAfter, [STORES.keys, STORES.notes, STORES.audioChunks, STORES.audioMeta], "readonly", async (tx) => ({
      keyRow: await request(tx.objectStore(STORES.keys).get(WEB_SEAL_KEY_ID)) as { encKey?: CryptoKey } | undefined,
      notes: await request(tx.objectStore(STORES.notes).getAll()),
      chunks: await request(tx.objectStore(STORES.audioChunks).getAll()),
      meta: await request(tx.objectStore(STORES.audioMeta).getAll()),
    }));
    dbAfter.close();

    expect(afterDump.keyRow?.encKey).toBeDefined();
    expect(afterDump.keyRow?.encKey).not.toBe(beforeDump.keyRow?.encKey);
    expect(afterDump.notes).toEqual([]);
    expect(afterDump.chunks).toEqual([]);
    expect(afterDump.meta).toEqual([]);
  });

  test("active post-migration v2 reads ignore or reject non-envelope plaintext rows and raw keys", async () => {
    const { request, transact } = await import("./idb");
    const env = newIdbEnv();
    const store = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    const owner = "did:pkh:eip155:1:0xAliceV2Only";
    await store.setAccountState({ status: "signed_in", accountDid: owner, transitionGen: 1 });

    const db = await openWebDb(env, "exo-voice-notes");
    try {
      const keyRow = await transact(db, [STORES.keys], "readonly", (tx) =>
        request(tx.objectStore(STORES.keys).get(WEB_SEAL_KEY_ID)),
      ) as WebSealKeyRecord;

      const plaintextNote = {
        id: "raw-plain-note",
        startedAt: 1000,
        durationMs: 1000,
        mimeType: "audio/webm",
        sizeBytes: 8,
        version: 2,
        rev: 1,
        owner,
        transitionGen: 1,
        source: "in_app",
        options: { transcriber: "on-device", identifySpeakers: false },
        input: null,
        spans: [],
        silencedMs: 0,
        silencedEvents: 0,
        noSignalMs: 0,
        wallMs: 1000,
        pausedMs: 0,
        firstAudioAt: 1000,
        captureStoppedAt: 2000,
        recovered: false,
        endedUnexpectedly: false,
        lastHeartbeatAt: 2000,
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
      };
      const plaintextSession = {
        id: "raw-plain-session",
        startedAt: 1000,
        source: "in_app",
        owner,
        transitionGen: 1,
        options: { transcriber: "on-device", identifySpeakers: false },
        mimeType: "audio/webm",
        input: null,
        maxDurationMs: 60_000,
        intent: "recording",
        audioMs: 0,
        bytes: 8,
        pausedMs: 0,
        pauseStartedAt: null,
        spans: [],
        firstAudioAt: null,
        lastHeartbeatAt: 1000,
        recoveryAttempts: 0,
      };

      expect(await unsealVoiceNotesStoreRow(keyRow, STORES.notes, plaintextNote)).toBeNull();
      expect(await unsealVoiceNotesStoreRow(null, STORES.notes, plaintextNote)).toBeNull();

      const macPlainNote = await hmacHex(keyRow.macKey, `${STORES.notes}:mac-plain-note`);
      const macPlainSession = await hmacHex(keyRow.macKey, `${STORES.sessions}:mac-plain-session`);
      const macRawAudio = await hmacHex(keyRow.macKey, "audio:raw-audio-id");
      const macBadChunkAudio = await hmacHex(keyRow.macKey, "audio:sealed-meta-plain-chunk");
      const macMissingChunkAudio = await hmacHex(keyRow.macKey, "audio:sealed-meta-raw-chunk");
      const sealedMetaPlainChunk = await sealJsonPayload(
        keyRow.encKey,
        { id: "sealed-meta-plain-chunk", size: 8, finalized: true },
        "exo-voice-notes:v2:audioMeta:sealed-meta-plain-chunk",
      );
      const sealedMetaRawChunk = await sealJsonPayload(
        keyRow.encKey,
        { id: "sealed-meta-raw-chunk", size: 8, finalized: true },
        "exo-voice-notes:v2:audioMeta:sealed-meta-raw-chunk",
      );

      await transact(db, [STORES.notes, STORES.sessions, STORES.audioMeta, STORES.audioChunks], "readwrite", (tx) => {
        tx.objectStore(STORES.notes).put(plaintextNote);
        tx.objectStore(STORES.sessions).put(plaintextSession);
        tx.objectStore(STORES.audioMeta).put({ id: "raw-audio-id", size: 8, finalized: true });
        tx.objectStore(STORES.audioChunks).put({ id: "raw-audio-id", offset: 0, bytes: bytesOf(8, 1).buffer });

        tx.objectStore(STORES.notes).put({ ...plaintextNote, id: macPlainNote });
        tx.objectStore(STORES.sessions).put({ ...plaintextSession, id: macPlainSession });
        tx.objectStore(STORES.audioMeta).put({ id: macRawAudio, size: 8, finalized: true });

        tx.objectStore(STORES.audioMeta).put({ id: macBadChunkAudio, payload: sealedMetaPlainChunk });
        tx.objectStore(STORES.audioChunks).put({ id: macBadChunkAudio, offset: 0, bytes: bytesOf(8, 2).buffer });
        tx.objectStore(STORES.audioMeta).put({ id: macMissingChunkAudio, payload: sealedMetaRawChunk });
        tx.objectStore(STORES.audioChunks).put({ id: "sealed-meta-raw-chunk", offset: 0, bytes: bytesOf(8, 3).buffer });
      });

      expect((await store.listPending()).recordings).toEqual([]);
      expect(await store.getSession("raw-plain-session")).toBeNull();
      expect(await store.getSession("mac-plain-session")).toBeNull();
      await expect(store.readNoteAudio("raw-plain-note")).rejects.toMatchObject({ code: "not_found" });
      await expect(store.readNoteAudio("mac-plain-note")).rejects.toMatchObject({ code: "not_found" });

      expect(await store.audio.size("raw-audio-id")).toBe(0);
      expect(await store.audio.read("raw-audio-id", 0, 8)).toEqual(new Uint8Array(0));
      await expect(store.audio.read("sealed-meta-plain-chunk", 0, 8)).rejects.toMatchObject({ code: "audio_corrupt" });
      await expect(store.audio.read("sealed-meta-raw-chunk", 0, 8)).rejects.toMatchObject({ code: "audio_corrupt" });
    } finally {
      db.close();
      store.close();
    }
  });
});
