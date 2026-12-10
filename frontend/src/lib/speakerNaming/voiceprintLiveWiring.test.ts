import { describe, expect, test } from "bun:test";
import type { SessionStore } from "@tinyboilerplate/client";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { audioBaseKey, putAudio, blobPartSource } from "@/lib/audio/audioStore";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { encodeWavPcm16, TRANSCRIPTION_SAMPLE_RATE } from "@/lib/voiceNotes/voiceNoteAudio";
import { namingSpace } from "./namingSpace.fixture";
import {
  loadActiveVoiceprintDelegations,
  parseBiometricConsentCallbackHash,
  saveBiometricConsentCallback,
  createPeerVoiceprintInvite,
  deletePendingVoiceprintInvite,
  formatVoiceprintShareMessage,
  listPendingVoiceprintInvites,
  OpenKeyAuthRequiredError,
  pollPendingVoiceprintInvites,
  saveVoiceprintDelegation,
  stashPendingConsentHash,
  takeStashedConsentHash,
} from "./voiceprintDelegationStore";
import { clipSpeakerTracks } from "./voiceprintTrackLoader";
import { createLiveVoiceprintMatcher } from "./voiceprintLiveMatcher";

const SEALED_ENVELOPE = {
  schema: "tinycloud.biometrics.voiceprint.sealed/v1",
  alg: "aes-256-gcm",
  dim: 192,
  model_id: "nemo-en-titanet-small",
  model_version: "1",
  channel_type: "close_talk",
  enrolled_speech_secs: 12,
  calibration_version: "cosine-clip-v1",
  consent_record_id: "bcr-1",
  iv_b64: Buffer.alloc(12, 1).toString("base64"),
  ciphertext_b64: Buffer.alloc(192 * 4, 2).toString("base64"),
  tag_b64: Buffer.alloc(16, 3).toString("base64"),
};

describe("voiceprintDelegationStore", () => {
  test("parses OpenKey #biometric_consent fragment, saves to tcw.kv, and filters expired delegations", async () => {
    const space = namingSpace();
    const now = Date.parse("2026-12-08T12:00:00Z");

    const callback = {
      delegationCid: "bafkreihunter1234567890",
      delegation: "eyJzaXdlIjoiLi4uIn0",
      ownerDid: "did:pkh:eip155:1:0x7F2176e7a10F20a38fD06488Db8A41AbBCeA52ce",
      optionalDisplayName: "Hunter Horsfall",
      purpose: "voiceprint_peer_match",
      expiresAt: "2027-01-08T12:00:00Z",
      biometricOnly: true,
      linkId: "bcl_test123",
      sealedVoiceprint: SEALED_ENVELOPE,
    };
    const hash = `#biometric_consent=${Buffer.from(JSON.stringify(callback), "utf8").toString("base64url")}`;
    const parsed = parseBiometricConsentCallbackHash(hash);
    expect(parsed).not.toBeNull();
    expect(parsed!.delegationCid).toBe("bafkreihunter1234567890");
    expect(parsed!.sealedVoiceprint).toEqual(SEALED_ENVELOPE);

    expect(await saveBiometricConsentCallback(space.tcw, parsed!)).toBe(true);

    // Save an expired delegation to verify it is filtered out.
    expect(await saveVoiceprintDelegation(space.tcw, {
      delegateId: "bafkreiexpired999",
      displayName: "Expired Guest",
      ownerDid: "did:pkh:eip155:1:0x1111111111111111111111111111111111111111",
      delegation: "expired",
      expiresAt: "2026-12-01T00:00:00Z",
      voiceprint: SEALED_ENVELOPE,
    })).toBe(true);

    const active = await loadActiveVoiceprintDelegations(space.tcw, { nowMs: now });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      delegateId: "bafkreihunter1234567890",
      displayName: "Hunter Horsfall",
      voiceprint: SEALED_ENVELOPE,
    });
  });

  test("rejects malformed or non-biometric callback hashes", () => {
    expect(parseBiometricConsentCallbackHash("")).toBeNull();
    expect(parseBiometricConsentCallbackHash("#biometric_consent=not-json")).toBeNull();
    const bad = Buffer.from(JSON.stringify({ delegationCid: "bad id with spaces", biometricOnly: true }), "utf8").toString("base64url");
    expect(parseBiometricConsentCallbackHash(`#biometric_consent=${bad}`)).toBeNull();
  });
});

describe("clipSpeakerTracks", () => {
  test("slices non-overlapping turns from the right stereo channel and caps each track to maxClipSecs", () => {
    const sr = TRANSCRIPTION_SAMPLE_RATE;
    const ch0 = new Float32Array(sr * 30).fill(0.1);
    const ch1 = new Float32Array(sr * 30).fill(0.4);
    const sentences: FirefliesSentence[] = [
      { index: 0, speaker_name: "Me", channel: 0, start_time: 0, end_time: 20, text: "host" },
      { index: 1, speaker_name: "Them 1", channel: 1, start_time: 2, end_time: 12, text: "turn 1" },
      { index: 2, speaker_name: "Them 1", channel: 1, start_time: 14, end_time: 26, text: "turn 2" },
      { index: 3, speaker_name: "Them 2", channel: 1, start_time: 27, end_time: 28, text: "too short" },
    ];
    const { tracks } = clipSpeakerTracks(
      { channels: [ch0, ch1], sampleRate: sr },
      sentences,
      ["Them 1", "Them 2"],
      { maxClipSecs: 15, minClipSecs: 2 },
    );
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.track_id).toBe("Them 1");
    expect(tracks[0]!.track_mode).toBe("isolated_opted_in");
    expect(tracks[0]!.encoding).toBe("wav");
    // 15s of 16 kHz mono 16-bit PCM = 44 + 480000 bytes
    const rawWav = Buffer.from(tracks[0]!.audio_b64, "base64");
    expect(rawWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(rawWav.byteLength).toBe(44 + 15 * sr * 2);
  });
});

describe("createLiveVoiceprintMatcher", () => {
  test("mints & caches short-lived backend match token, loads KV delegations + clipped tracks, and posts directly to PTX", async () => {
    const space = namingSpace();
    const sr = TRANSCRIPTION_SAMPLE_RATE;
    const sentences: FirefliesSentence[] = [
      { index: 0, speaker_name: "Me", channel: 0, start_time: 0, end_time: 5, text: "hi" },
      { index: 1, speaker_name: "Them 1", channel: 1, start_time: 5, end_time: 12, text: "hello there" },
    ];
    await space.note("note-live", sentences);

    // Make namingSpace()'s in-memory KV return Uint8Array for `{ binary: true }` like real TinyCloudWeb does.
    const origGet = space.tcw.kv.get.bind(space.tcw.kv);
    (space.tcw.kv as { get: (k: string, o?: { binary?: boolean }) => Promise<any> }).get = async (k, o) => {
      const res = await origGet(k);
      if (res.ok && o?.binary && res.data?.data instanceof Blob) {
        return { ok: true, data: { data: new Uint8Array(await res.data.data.arrayBuffer()) } };
      }
      return res;
    };

    // Store a real 15s WAV in space.kv so getAudio finds it
    const pcm = new Float32Array(sr * 15);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 20) * 0.25;
    const wavBytes = encodeWavPcm16(pcm, sr);
    await putAudio(space.tcw.kv, audioBaseKey(VOICE_NOTE_SOURCE, "note-live"), blobPartSource(new Blob([wavBytes], { type: "audio/wav" })), {
      fileName: "note-live.wav",
      mimeType: "audio/wav",
    });

    await saveVoiceprintDelegation(space.tcw, {
      delegateId: "bafkreihunterlive",
      displayName: "Hunter Horsfall",
      ownerDid: "did:pkh:eip155:1:0x7F2176e7a10F20a38fD06488Db8A41AbBCeA52ce",
      delegation: "dlg",
      expiresAt: "2027-01-01T00:00:00Z",
      voiceprint: SEALED_ENVELOPE,
    });

    let tokenMints = 0;
    let ptxMatchCalls = 0;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === "https://api.tinychat.test/api/transcriber/private-cloud/biometrics/match-token") {
        tokenMints++;
        expect((init?.headers as Record<string, string>)["X-Requested-With"]).toBe("XMLHttpRequest");
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer session-jwt");
        return new Response(JSON.stringify({
          ptx_origin: "https://ptx.tinycloud.test",
          token: "tcbm_live_short_token.sig",
          expires_at: "2026-12-08T12:05:00Z",
          ttl_seconds: 300,
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (target === "https://ptx.tinycloud.test/v1/biometrics/voiceprint/match") {
        ptxMatchCalls++;
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tcbm_live_short_token.sig");
        const body = JSON.parse(String(init?.body ?? "{}")) as { tracks: { track_id: string }[]; candidates: { voiceprint: unknown }[] };
        expect(body.candidates[0]!.voiceprint).toEqual(SEALED_ENVELOPE);
        return new Response(JSON.stringify({
          model_id: "nemo-en-titanet-small",
          model_version: "1",
          results: [{
            track_id: body.tracks[0]!.track_id,
            delegate_id: "bafkreihunterlive",
            display_name: "Hunter Horsfall",
            confidence: 0.89,
            matched: true,
            abstained: false,
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    }) as unknown as typeof fetch;

    const fakeSession = { getToken: () => "session-jwt", isExpired: () => false } as unknown as SessionStore;
    const fakeDecode = async () => ({ channels: [pcm, pcm], sampleRate: sr });

    const matcher = createLiveVoiceprintMatcher({
      tcw: space.tcw,
      backendUrl: "https://api.tinychat.test",
      sessionStore: fakeSession,
      fetchImpl: fakeFetch,
      decode: fakeDecode,
      now: () => Date.parse("2026-12-08T12:00:00Z"),
    });

    const r1 = await matcher({ sourceId: "note-live", eligibleLabels: ["Them 1"], candidateNames: [] }, new AbortController().signal);
    const r2 = await matcher({ sourceId: "note-live", eligibleLabels: ["Them 1"], candidateNames: [] }, new AbortController().signal);

    expect(tokenMints).toBe(1); // cached across calls within TTL
    expect(ptxMatchCalls).toBe(2);
    expect(r1).toEqual([{
      track_id: "Them 1",
      delegate_id: "bafkreihunterlive",
      display_name: "Hunter Horsfall",
      confidence: 0.89,
      matched: true,
      abstained: false,
    }]);
    expect(r2).toEqual(r1);
  });
});

describe("cross-device peer voiceprint invite & claim loop", () => {
  test("creates pending invite, polls pending -> approved, saves sealed delegation to tcw.kv, and DELETEs /result", async () => {
    const space = namingSpace();
    // Add del() to namingSpace mock kv
    const kvMap = new Map<string, string>();
    const origPut = space.tcw.kv.put.bind(space.tcw.kv);
    const origGet = space.tcw.kv.get.bind(space.tcw.kv);
    const origList = space.tcw.kv.list.bind(space.tcw.kv);
    (space.tcw.kv as any).put = async (k: string, v: string, o?: any) => { kvMap.set(k, v); return origPut(k, v, o); };
    (space.tcw.kv as any).get = async (k: string) => kvMap.has(k) ? origGet(k) : { ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } };
    (space.tcw.kv as any).list = async ({ path }: { path: string }) => ({ ok: true, data: { keys: [...kvMap.keys()].filter((k) => k.startsWith(path)), truncated: false } });
    (space.tcw.kv as any).delete = async (k: string) => { kvMap.delete(k); return { ok: true, data: {} }; };
    void origList;

    let phase: "pending" | "approved" = "pending";
    let deletedResult = false;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === "https://api.openkey.so/api/biometrics/consent-links" && init?.method === "POST") {
        return new Response(JSON.stringify({
          linkId: "bcl_peer_12345",
          path: "/a/bcl_peer_12345",
          expiresAt: "2027-01-01T00:00:00Z",
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (target === "https://api.openkey.so/api/biometrics/consent-links/bcl_peer_12345/result" && init?.method === "GET") {
        if (phase === "pending") return new Response(JSON.stringify({ status: "pending", linkId: "bcl_peer_12345" }), { status: 200 });
        return new Response(JSON.stringify({
          status: "approved",
          linkId: "bcl_peer_12345",
          callback: {
            delegationCid: "bafkreipeerhunter123",
            delegation: "eyJzaXdlIjoiLi4uIn0",
            ownerDid: "did:pkh:eip155:1:0x7F2176e7a10F20a38fD06488Db8A41AbBCeA52ce",
            optionalDisplayName: "Hunter Horsfall",
            purpose: "voiceprint_peer_match",
            expiresAt: "2027-01-01T00:00:00Z",
            biometricOnly: true,
            linkId: "bcl_peer_12345",
            sealedVoiceprint: SEALED_ENVELOPE,
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target === "https://api.openkey.so/api/biometrics/consent-links/bcl_peer_12345/result" && init?.method === "DELETE") {
        deletedResult = true;
        return new Response(JSON.stringify({ consumed: true, linkId: "bcl_peer_12345" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${init?.method} ${target}`);
    }) as unknown as typeof fetch;

    const created = await createPeerVoiceprintInvite({
      tcw: space.tcw,
      openkeyApiUrl: "https://api.openkey.so",
      openkeyWebUrl: "https://openkey.so",
      requesterName: "Roman",
      recipientHint: "Hunter",
      fetchImpl: fakeFetch,
    });
    expect(created.shareUrl).toBe("https://openkey.so/a/bcl_peer_12345");
    expect(await listPendingVoiceprintInvites(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") })).toHaveLength(1);

    // Poll while pending
    const p1 = await pollPendingVoiceprintInvites({
      tcw: space.tcw, openkeyApiUrl: "https://api.openkey.so", fetchImpl: fakeFetch, nowMs: Date.parse("2026-12-08T12:00:00Z"),
    });
    expect(p1).toEqual({ claimed: 0, pending: 1, cleared: 0 });

    // Peer approves on their device -> creator polls -> claimed & saved & deleted on OpenKey
    phase = "approved";
    const p2 = await pollPendingVoiceprintInvites({
      tcw: space.tcw, openkeyApiUrl: "https://api.openkey.so", fetchImpl: fakeFetch, nowMs: Date.parse("2026-12-08T12:00:00Z"),
    });
    expect(p2).toEqual({ claimed: 1, pending: 0, cleared: 0 });
    expect(deletedResult).toBe(true);
    expect(await listPendingVoiceprintInvites(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") })).toHaveLength(0);

    const active = await loadActiveVoiceprintDelegations(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ delegateId: "bafkreipeerhunter123", displayName: "Hunter Horsfall", voiceprint: SEALED_ENVELOPE });
  });

  test("stashes and drains #biometric_consent hash across sign-in via sessionStorage", () => {
    const store = new Map<string, string>();
    (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
      key: () => null,
      length: 0,
    };
    const cb = {
      delegationCid: "bafkreistash123",
      delegation: "dlg",
      ownerDid: "did:pkh:eip155:1:0x7F2176e7a10F20a38fD06488Db8A41AbBCeA52ce",
      optionalDisplayName: "Hunter",
      purpose: "voiceprint_peer_match",
      expiresAt: "2027-01-01T00:00:00Z",
      biometricOnly: true,
      linkId: "bcl_stash",
      sealedVoiceprint: SEALED_ENVELOPE,
    };
    const hash = `#biometric_consent=${Buffer.from(JSON.stringify(cb), "utf8").toString("base64url")}`;
    expect(stashPendingConsentHash(hash)).toBe(true);
    expect(takeStashedConsentHash()).toBe(hash);
    expect(takeStashedConsentHash()).toBeNull();
  });

  test("supersedes older delegations for the same ownerDid so re-inviting a peer never causes a PTX margin tie", async () => {
    const space = namingSpace();
    const kvMap = new Map<string, string>();
    const origPut = space.tcw.kv.put.bind(space.tcw.kv);
    const origGet = space.tcw.kv.get.bind(space.tcw.kv);
    (space.tcw.kv as any).put = async (k: string, v: string, o?: any) => { kvMap.set(k, v); return origPut(k, v, o); };
    (space.tcw.kv as any).get = async (k: string) => kvMap.has(k) ? origGet(k) : { ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } };
    (space.tcw.kv as any).list = async ({ path }: { path: string }) => ({ ok: true, data: { keys: [...kvMap.keys()].filter((k) => k.startsWith(path)), truncated: false } });
    (space.tcw.kv as any).delete = async (k: string) => { kvMap.delete(k); return { ok: true, data: {} }; };

    const ownerDid = "did:pkh:eip155:1:0x7F2176e7a10F20a38fD06488Db8A41AbBCeA52ce";
    await saveVoiceprintDelegation(space.tcw, {
      delegateId: "bafkreiold111",
      displayName: "Alice Old",
      ownerDid,
      delegation: "dlg-old",
      expiresAt: "2027-01-01T00:00:00Z",
      savedAt: "2026-12-01T00:00:00Z",
      voiceprint: SEALED_ENVELOPE,
    });
    await saveVoiceprintDelegation(space.tcw, {
      delegateId: "bafkreinew222",
      displayName: "Alice New",
      ownerDid,
      delegation: "dlg-new",
      expiresAt: "2027-06-01T00:00:00Z",
      savedAt: "2026-12-08T00:00:00Z",
      voiceprint: SEALED_ENVELOPE,
    });

    const active = await loadActiveVoiceprintDelegations(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ delegateId: "bafkreinew222", displayName: "Alice New" });
  });

  test("throws OpenKeyAuthRequiredError on 401/terms_required, formats share message, and cancels pending invites", async () => {
    const space = namingSpace();
    const kvMap = new Map<string, string>();
    const origPut = space.tcw.kv.put.bind(space.tcw.kv);
    const origGet = space.tcw.kv.get.bind(space.tcw.kv);
    (space.tcw.kv as any).put = async (k: string, v: string, o?: any) => { kvMap.set(k, v); return origPut(k, v, o); };
    (space.tcw.kv as any).get = async (k: string) => kvMap.has(k) ? origGet(k) : { ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } };
    (space.tcw.kv as any).list = async ({ path }: { path: string }) => ({ ok: true, data: { keys: [...kvMap.keys()].filter((k) => k.startsWith(path)), truncated: false } });
    (space.tcw.kv as any).delete = async (k: string) => { kvMap.delete(k); return { ok: true, data: {} }; };

    await expect(createPeerVoiceprintInvite({
      tcw: space.tcw,
      openkeyApiUrl: "https://api.openkey.so",
      openkeyWebUrl: "https://openkey.so",
      requesterName: "TinyCloud One",
      fetchImpl: (async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })) as unknown as typeof fetch,
    })).rejects.toBeInstanceOf(OpenKeyAuthRequiredError);

    const created = await createPeerVoiceprintInvite({
      tcw: space.tcw,
      openkeyApiUrl: "https://api.openkey.so",
      openkeyWebUrl: "https://openkey.so",
      requesterName: "TinyCloud One",
      recipientHint: "Alice",
      fetchImpl: (async () => new Response(JSON.stringify({
        linkId: "bcl_cancel_999",
        path: "/a/bcl_cancel_999",
        expiresAt: "2027-01-01T00:00:00Z",
      }), { status: 201 })) as unknown as typeof fetch,
    });
    expect(formatVoiceprintShareMessage(created.shareUrl, "Alice")).toContain("Hi Alice —");
    expect(formatVoiceprintShareMessage(created.shareUrl)).toContain(created.shareUrl);
    expect(await listPendingVoiceprintInvites(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") })).toHaveLength(1);
    expect(await deletePendingVoiceprintInvite(space.tcw, "bcl_cancel_999")).toBe(true);
    expect(await listPendingVoiceprintInvites(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") })).toHaveLength(0);
  });
});
