import { describe, expect, test } from "bun:test";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { audioBaseKey, putAudio, blobPartSource } from "@/lib/audio/audioStore";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { __setVoiceNotesForTests, type VoiceNotesPlugin } from "@/lib/voiceNotes/nativeVoiceNotes";
import { encodeWavPcm16, TRANSCRIPTION_SAMPLE_RATE } from "@/lib/voiceNotes/voiceNoteAudio";
import { namingSpace } from "./namingSpace.fixture";
import {
  loadActiveVoiceprintDelegations,
  parseBiometricConsentCallbackObject,
  saveBiometricConsentCallback,
  createPeerVoiceprintInvite,
  deletePendingVoiceprintInvite,
  formatVoiceprintShareMessage,
  listPendingVoiceprintInvites,
  OpenKeyAuthRequiredError,
  pollPendingVoiceprintInvites,
  saveVoiceprintDelegation,
} from "./voiceprintDelegationStore";
import { clipSpeakerTracks, createSpaceVoiceprintTrackLoader } from "./voiceprintTrackLoader";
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
  test("saves only OpenKey result metadata to tcw.kv and filters expired delegations", async () => {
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
    const parsed = parseBiometricConsentCallbackObject(callback);
    expect(parsed).not.toBeNull();
    expect(parsed!.delegationCid).toBe("bafkreihunter1234567890");
    expect(parsed).not.toHaveProperty("sealedVoiceprint");

    expect(await saveBiometricConsentCallback(space.tcw, parsed!)).toBe(true);

    // Save an expired delegation to verify it is filtered out.
    expect(await saveVoiceprintDelegation(space.tcw, {
      delegateId: "bafkreiexpired999",
      displayName: "Expired Guest",
      ownerDid: "did:pkh:eip155:1:0x1111111111111111111111111111111111111111",
      expiresAt: "2026-12-01T00:00:00Z",
    })).toBe(true);

    const active = await loadActiveVoiceprintDelegations(space.tcw, { nowMs: now });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      delegateId: "bafkreihunter1234567890",
      displayName: "Hunter Horsfall",
      ownerDid: callback.ownerDid,
    });
  });

  test("rejects malformed or non-biometric consent results", () => {
    expect(parseBiometricConsentCallbackObject(null)).toBeNull();
    expect(parseBiometricConsentCallbackObject("not-json")).toBeNull();
    expect(parseBiometricConsentCallbackObject({ delegationCid: "bad id with spaces", biometricOnly: true })).toBeNull();
  });
});

test("local-only recordings are matched from the owning account and never read for another account", async () => {
  const space = namingSpace();
  const id = "device-note";
  await space.note(id, [{ index: 0, speaker_name: "Speaker 1", start_time: 0, end_time: 4, text: "Welcome." }]);
  const pcm = new Float32Array(4 * TRANSCRIPTION_SAMPLE_RATE).fill(0.25);
  const wav = Buffer.from(encodeWavPcm16(pcm, TRANSCRIPTION_SAMPLE_RATE));
  let owner = "did:test:someone-else";
  let reads = 0;
  const plugin = {
    async listPending() { return { recordings: [{ id, owner, sizeBytes: wav.length, mimeType: "audio/wav" }] }; },
    async readAudioChunk() { reads++; return { base64: wav.toString("base64"), size: wav.length }; },
  } as unknown as VoiceNotesPlugin;
  const load = createSpaceVoiceprintTrackLoader(space.tcw, {
    decode: async (bytes) => {
      expect(Buffer.compare(Buffer.from(bytes), wav)).toBe(0);
      return { channels: [pcm], sampleRate: TRANSCRIPTION_SAMPLE_RATE };
    },
  });
  __setVoiceNotesForTests(plugin, { available: true });
  try {
    const { signal } = new AbortController();
    expect((await load(id, ["Speaker 1"], signal)).tracks).toEqual([]);
    expect(reads).toBe(0);
    owner = space.tcw.did!;
    const { tracks } = await load(id, ["Speaker 1"], signal);
    expect(tracks[0]?.pcm[0]).toBe(0.25);
    expect(pcm[0]).toBe(0);
  } finally {
    __setVoiceNotesForTests(null, { available: null });
  }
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
    expect(tracks[0]!.pcm.length).toBe(15 * sr);
    expect(tracks[0]!.pcm.every((sample) => sample === Math.fround(0.4))).toBe(true);
  });
});

describe("createLiveVoiceprintMatcher", () => {
  test("embeds clipped PCM locally and sends only the probe and grant to OpenKey", async () => {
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
      expiresAt: "2027-01-01T00:00:00Z",
    });

    const calls: string[] = [];
    const embedding = Buffer.alloc(192 * 4, 1).toString("base64");
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push(url);
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer openkey-token");
      expect(JSON.parse(String(init.body))).toEqual({
        delegationCid: "bafkreihunterlive", dim: 192, model_id: "nemo-titanet-large", embedding_fp32_b64: embedding,
      });
      return Response.json({ match: true });
    }) as unknown as typeof fetch;
    const fakeDecode = async () => ({ channels: [pcm.slice(), pcm.slice()], sampleRate: sr });

    const matcher = createLiveVoiceprintMatcher({
      tcw: space.tcw,
      openkeyApiUrl: "https://api.openkey.so",
      getAuthToken: async () => "openkey-token",
      embed: async (clip) => {
        expect(clip.length).toBe(7 * sr);
        expect(clip[0]).toBe(pcm[5 * sr]);
        return embedding;
      },
      fetchImpl: fakeFetch,
      decode: fakeDecode,
      now: () => Date.parse("2026-12-08T12:00:00Z"),
    });

    const r1 = await matcher({ sourceId: "note-live", eligibleLabels: ["Them 1"], candidateNames: [] }, new AbortController().signal);
    const r2 = await matcher({ sourceId: "note-live", eligibleLabels: ["Them 1"], candidateNames: [] }, new AbortController().signal);

    expect(calls).toEqual(Array(2).fill("https://api.openkey.so/api/biometrics/match"));
    expect(r1).toEqual([{
      track_id: "Them 1",
      delegate_id: "bafkreihunterlive",
      display_name: "Hunter Horsfall",
      matched: true,
      abstained: false,
    }]);
    expect(r2).toEqual(r1);
  });
});

describe("cross-device peer voiceprint invite & claim loop", () => {
  test("creates pending invite, polls pending -> approved, saves metadata to tcw.kv, and DELETEs /result", async () => {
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
      recipientName: "Hunter",
      getAuthToken: async () => "openkey-token",
      fetchImpl: fakeFetch,
    });
    expect(created.shareUrl).toBe("https://openkey.so/a/bcl_peer_12345");
    expect(await listPendingVoiceprintInvites(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") })).toHaveLength(1);

    // Poll while pending
    const p1 = await pollPendingVoiceprintInvites({
      getAuthToken: async () => "openkey-token",
      tcw: space.tcw, openkeyApiUrl: "https://api.openkey.so", fetchImpl: fakeFetch, nowMs: Date.parse("2026-12-08T12:00:00Z"),
    });
    expect(p1).toEqual({ claimed: 0, pending: 1, cleared: 0 });

    // Peer approves on their device -> creator polls -> claimed & saved & deleted on OpenKey
    phase = "approved";
    const p2 = await pollPendingVoiceprintInvites({
      getAuthToken: async () => "openkey-token",
      tcw: space.tcw, openkeyApiUrl: "https://api.openkey.so", fetchImpl: fakeFetch, nowMs: Date.parse("2026-12-08T12:00:00Z"),
    });
    expect(p2).toEqual({ claimed: 1, pending: 0, cleared: 0 });
    expect(deletedResult).toBe(true);
    expect(await listPendingVoiceprintInvites(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") })).toHaveLength(0);

    const active = await loadActiveVoiceprintDelegations(space.tcw, { nowMs: Date.parse("2026-12-08T12:00:00Z") });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ delegateId: "bafkreipeerhunter123", displayName: "Hunter Horsfall" });
    expect(active[0]).not.toHaveProperty("voiceprint");
  });

  test("supersedes older delegations for the same ownerDid so re-inviting a peer never causes a tie", async () => {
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
      expiresAt: "2027-01-01T00:00:00Z",
      savedAt: "2026-12-01T00:00:00Z",
    });
    await saveVoiceprintDelegation(space.tcw, {
      delegateId: "bafkreinew222",
      displayName: "Alice New",
      ownerDid,
      expiresAt: "2027-06-01T00:00:00Z",
      savedAt: "2026-12-08T00:00:00Z",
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
      recipientName: "Alice",
      getAuthToken: async () => "expired",
      fetchImpl: (async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })) as unknown as typeof fetch,
    })).rejects.toBeInstanceOf(OpenKeyAuthRequiredError);

    const created = await createPeerVoiceprintInvite({
      tcw: space.tcw,
      openkeyApiUrl: "https://api.openkey.so",
      openkeyWebUrl: "https://openkey.so",
      requesterName: "TinyCloud One",
      recipientName: "Alice",
      getAuthToken: async () => "openkey-token",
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
