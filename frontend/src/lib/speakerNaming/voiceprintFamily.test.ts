import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { audioBaseKey, blobPartSource, putAudio } from "@/lib/audio/audioStore";
import { encodeWavPcm16, TRANSCRIPTION_SAMPLE_RATE } from "@/lib/voiceNotes/voiceNoteAudio";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import type { NameSuggestions } from "./nameSuggestions";
import { createNamingRunner } from "./namingRunner";
import { CALL, CALL_REPLY, namingSpace } from "./namingSpace.fixture";
import {
  createPeerVoiceprintInvite, discoverVoiceprintPeers, formatVoiceprintShareMessage,
  OpenKeyAuthRequiredError, pollPendingVoiceprintInvites, saveFamilyVoiceprintLabel,
  saveVoiceprintDelegation, voiceprintDelegationKey, voiceprintEnrollment, voiceprintPendingInviteKey,
} from "./voiceprintDelegationStore";
import { voiceprintFamilyEnabled, voiceprintNamingEnabled } from "./voiceprintFeature";
import { createLiveVoiceprintMatcher } from "./voiceprintLiveMatcher";

const familyScope = "tinycloud-one/v1";
const requesterDid = `did:pkh:eip155:1:0x${"aB".repeat(20)}`;
const ownerDid = `did:pkh:eip155:1:0x${"cD".repeat(20)}`;
const nowMs = Date.parse("2026-12-10T00:00:00Z");
const expiresAt = "2031-02-01T00:00:00Z";
const grant = { delegationCid: "family-alice", ownerDid, optionalDisplayName: "Alice Chen", purpose: "voiceprint_peer_match", expiresAt };
const second = { ...grant, ownerDid: `did:pkh:eip155:1:0x${"2".repeat(40)}`, delegationCid: "family-bob", optionalDisplayName: "Bob Stone" };
const discovered = { familyScope, requesterDid: requesterDid.toLowerCase(), canInvite: true, grants: [grant] };
const legacy = { delegateId: "web-peer", ownerDid: ownerDid.toLowerCase(), displayName: "Alice", expiresAt };
const openkeyApiUrl = "https://api.example.invalid";
const links = `${openkeyApiUrl}/api/biometrics/consent-links`;
const cacheKey = "xyz.tinycloud.tinychat/connectors/biometrics/family/tinycloud-one/v1/grants";
const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
const flags = ["VITE_BIOMETRICS_VOICEPRINTS", "VITE_BIOMETRICS_VOICEPRINT_FAMILY"];
const initialFlags = flags.map((name) => process.env[name]);

beforeEach(() => {
  for (const name of flags) process.env[name] = "true";
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://tinycloud.one") });
});
afterEach(() => {
  if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
  else Reflect.deleteProperty(globalThis, "location");
  flags.forEach((name, i) => {
    if (initialFlags[i] === undefined) delete process.env[name];
    else process.env[name] = initialFlags[i];
  });
});

function device() {
  const values = new Map<string, string>();
  const kv = {
    async get(key: string) { return { ok: values.has(key), data: { data: values.get(key) } }; },
    async put(key: string, value: string) { values.set(key, value); return { ok: true }; },
    async delete(key: string) { return { ok: values.delete(key) }; },
    async list({ path }: { path: string }) {
      return { ok: true, data: { keys: [...values.keys()].filter((key) => key.startsWith(path)) } };
    },
  };
  const tcw = { did: requesterDid, kv } as unknown as TinyCloudWeb;
  const replies: (Response | Error)[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (!reply) throw new Error("Unexpected request");
    return reply;
  }) as typeof fetch;
  const options = { tcw, nowMs, openkeyApiUrl, openkeyWebUrl: "https://example.invalid", fetchImpl,
    requesterName: "TinyCloud One", getAuthToken: async () => "fixture" };
  return { tcw, kv, options, replies, requests, values };
}

describe("family voiceprint invitations and discovery", () => {
  test("requires both gates and an exact production surface, not a local or preview callback", async () => {
    const { options, requests } = device();
    expect(voiceprintFamilyEnabled()).toBe(true);
    for (const origin of ["http://localhost:5173", "https://preview.tinychat-4jq.pages.dev", "https://tinycloud.one:8888", "https://localhost", "https://tinycloud.chat", "https://home.tinycloud.xyz"]) {
      Object.defineProperty(globalThis, "location", { value: new URL(origin) });
      expect(voiceprintNamingEnabled()).toBe(false);
      expect(voiceprintFamilyEnabled()).toBe(false);
      await expect(createPeerVoiceprintInvite({ ...options, familyScope })).rejects.toThrow("not available");
      expect(await discoverVoiceprintPeers(options)).toEqual({ peers: [], canInvite: false });
    }
    Object.defineProperty(globalThis, "location", { value: new URL("https://tinycloud.one") });
    for (const name of flags) {
      process.env[name] = "false";
      expect(voiceprintFamilyEnabled()).toBe(false);
      process.env[name] = "true";
    }
    Object.assign(options.tcw, { did: "did:key:session" });
    await expect(createPeerVoiceprintInvite({ ...options, familyScope })).rejects.toThrow("not available");
    expect(await discoverVoiceprintPeers(options)).toEqual({ peers: [], canInvite: false });
    expect(requests).toHaveLength(0);
  });

  test("accepts bundled native origins only on the matching simulated platform", () => {
    const native = spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    const platform = spyOn(Capacitor, "getPlatform");
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const channel = process.env.VITE_EXO_CHANNEL;
    try {
      delete process.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY;
      process.env.VITE_EXO_CHANNEL = "beta";
      native.mockReturnValue(false);
      expect(voiceprintFamilyEnabled()).toBe(false);
      native.mockReturnValue(true);
      for (const [os, origin] of [["ios", "capacitor://localhost"], ["android", "https://localhost"]]) {
        platform.mockReturnValue(os);
        Object.defineProperty(globalThis, "location", { value: new URL(origin) });
        expect(voiceprintFamilyEnabled()).toBe(true);
        Object.defineProperty(globalThis, "location", { value: new URL("http://localhost:5186") });
        expect(voiceprintFamilyEnabled()).toBe(false);
      }
      native.mockReturnValue(false);
      Object.defineProperty(globalThis, "window", { value: { __TAURI_INTERNALS__: {} }, configurable: true });
      Object.defineProperty(globalThis, "location", { value: new URL("tauri://localhost") });
      expect(voiceprintFamilyEnabled()).toBe(true);
      process.env.VITE_EXO_CHANNEL = "stable";
      expect(voiceprintFamilyEnabled()).toBe(false);
      process.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY = "true";
      expect(voiceprintFamilyEnabled()).toBe(true);
      process.env.VITE_EXO_CHANNEL = "beta";
      process.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY = "false";
      expect(voiceprintFamilyEnabled()).toBe(false);
    } finally {
      if (channel === undefined) delete process.env.VITE_EXO_CHANNEL;
      else process.env.VITE_EXO_CHANNEL = channel;
      native.mockRestore();
      platform.mockRestore();
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("a family link never enters old apps' pending queue or changes another permission; no silent downgrade", async () => {
    const { tcw, options, requests, replies, values } = device();
    const created = { linkId: "family-fixture", expiresAt, familyScope };
    await saveVoiceprintDelegation(tcw, legacy);
    replies.push(Response.json(created), Response.json({ linkId: "old", expiresAt }));
    const invite = await createPeerVoiceprintInvite({ ...options, familyScope });
    const body = JSON.parse(String(requests[0].init.body));
    expect(body).toMatchObject({ requesterDid, purpose: grant.purpose, processingSurface: "attested_tee", familyScope });
    expect(formatVoiceprintShareMessage(invite.shareUrl, "Alice", invite.familyScope)).toContain("web, macOS, iOS and Android");
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 0, claimed: 0, cleared: 0 });
    await expect(createPeerVoiceprintInvite({ ...options, familyScope })).rejects.toThrow("unreadable");
    expect(requests.map(({ url }) => url)).toEqual([links, links]);
    expect([...values.keys()]).toEqual([voiceprintDelegationKey(legacy.delegateId)]);
  });

  test("fresh device needs no pending link, callback or creator; duplicate sync writes only a sanitized snapshot", async () => {
    const { options, replies, requests, values } = device();
    const payload = { ...discovered, grants: [{ ...grant, state: "private", delegation: "signed", callback: {}, linkId: "private",
      template: {}, embedding_fp32_b64: "probe", access_token: "secret" }, grant, { ...grant, delegationCid: "older" },
      { ...second, expiresAt: new Date(nowMs).toISOString() }] };
    replies.push(Response.json(payload), Response.json(payload));
    const [a, b] = await Promise.all([discoverVoiceprintPeers(options), discoverVoiceprintPeers(options)]);
    const sanitized = { delegateId: grant.delegationCid, displayName: grant.optionalDisplayName, ownerDid, expiresAt, family: true };
    expect(a).toEqual({ peers: [sanitized], canInvite: true });
    expect(b).toEqual(a);
    for (const { url, init } of requests) {
      expect(url).toBe(`${links}/family-grants`);
      expect(init).toMatchObject({ method: "GET", credentials: "omit", cache: "no-store", redirect: "error" });
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture");
    }
    expect([...values.keys()]).toEqual([cacheKey]);
    expect(JSON.parse(values.get(cacheKey)!)).toEqual({ familyScope, requesterDid: requesterDid.toLowerCase(), grants: [sanitized] });
  });

  test("lost response, failed KV write, retry, revocation and stale cache never consume or authorize a grant", async () => {
    const { options, replies, kv, values } = device();
    replies.push(new Error("offline"), Response.json(discovered), Response.json(discovered),
      Response.json({ ...discovered, grants: [] }), new Response(null, { status: 403 }));
    await expect(discoverVoiceprintPeers(options)).rejects.toThrow("offline");
    const put = kv.put;
    kv.put = async () => { throw new Error("interrupted"); };
    expect((await discoverVoiceprintPeers(options)).peers).toHaveLength(1);
    expect(values.size).toBe(0);
    kv.put = put;
    expect((await discoverVoiceprintPeers(options)).peers).toHaveLength(1);
    const stale = values.get(cacheKey)!;
    expect((await discoverVoiceprintPeers(options)).peers).toEqual([]);
    expect(JSON.parse(values.get(cacheKey)!).grants).toEqual([]);
    values.set(cacheKey, stale);
    expect(await discoverVoiceprintPeers(options)).toEqual({ peers: [], canInvite: false });
  });

  test("an earlier permission lookup leaves a newer record-again observation in place", async () => {
    const { tcw, options, replies } = device();
    const requested = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const earlier = discoverVoiceprintPeers({ ...options, fetchImpl: (() => {
      requested.resolve();
      return pending.promise;
    }) as typeof fetch });
    try {
      await requested.promise;
      replies.push(Response.json(discovered));
      const { peers } = await discoverVoiceprintPeers(options);
      expect(peers.map(({ delegateId }) => delegateId)).toEqual([grant.delegationCid]);
      voiceprintEnrollment(tcw).begin(grant.delegationCid)(true);
    } finally {
      pending.resolve(Response.json({ ...discovered, grants: [] }));
      expect((await earlier).peers).toEqual([]);
    }

    replies.push(Response.json(discovered));
    const { peers } = await discoverVoiceprintPeers(options);
    expect(peers.map(({ delegateId }) => delegateId)).toEqual([grant.delegationCid]);
    expect(voiceprintEnrollment(tcw).missing(grant.delegationCid)).toBe(true);
  });

  test("rejects unauthenticated, mismatched and malformed discovery before writing KV", async () => {
    const { options, requests, replies, values } = device();
    await expect(discoverVoiceprintPeers({ ...options, getAuthToken: async () => null })).rejects.toBeInstanceOf(OpenKeyAuthRequiredError);
    expect(requests).toHaveLength(0);
    for (const invalid of [{ requesterDid: ownerDid }, { familyScope: "other" }, { canInvite: "true" },
      { grants: [{ ...grant, purpose: "other" }] }, { grants: [{ ...grant, ownerDid: "did:key:other" }] },
      { grants: [grant, { ...second, delegationCid: grant.delegationCid }] }, { grants: [{ ...grant, delegationCid: "../private" }] }]) {
      replies.push(Response.json({ ...discovered, ...invalid }));
      await expect(discoverVoiceprintPeers(options)).rejects.toThrow();
    }
    expect(values.size).toBe(0);
  });

  test("family wins per owner; legacy stays in scope through pending decline, partial membership and rollback", async () => {
    const { options, tcw, replies, requests, values } = device();
    await saveVoiceprintDelegation(tcw, legacy);
    const legacyKey = voiceprintDelegationKey(legacy.delegateId);
    const original = values.get(legacyKey);
    const linkId = "legacy-link";
    replies.push(Response.json({ linkId, expiresAt }), Response.json({ ...discovered, canInvite: false }),
      Response.json({ linkId, status: "declined" }), new Response(null, { status: 404 }));
    await createPeerVoiceprintInvite(options);
    expect(JSON.parse(String(requests[0].init.body))).not.toHaveProperty("familyScope");
    const active = await discoverVoiceprintPeers(options);
    expect(active.canInvite).toBe(false);
    expect(active.peers.map((peer) => peer.delegateId)).toEqual([grant.delegationCid]);
    expect(values.has(voiceprintPendingInviteKey(linkId))).toBe(true);
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 0, claimed: 0, cleared: 1 });
    expect(values.get(legacyKey)).toBe(original);
    expect((await discoverVoiceprintPeers(options)).peers.map((p) => p.delegateId)).toEqual([legacy.delegateId]);
    process.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY = "false";
    expect((await discoverVoiceprintPeers(options)).peers.map((p) => p.delegateId)).toEqual([legacy.delegateId]);
    expect(requests).toHaveLength(4);
  });

  test("an unnamed approval accepts a local name, never a guess or a nickname from another approval", async () => {
    const { options, replies } = device();
    const unnamed = { ...grant, optionalDisplayName: null };
    replies.push(...[unnamed, unnamed, { ...unnamed, delegationCid: "replacement" }].map((row) => Response.json({ ...discovered, grants: [row] })));
    expect((await discoverVoiceprintPeers(options)).peers[0]).toMatchObject({ displayName: "", editableLabel: true });
    await expect(saveFamilyVoiceprintLabel(options.tcw, grant.delegationCid, "Unknown")).rejects.toThrow();
    await saveFamilyVoiceprintLabel(options.tcw, grant.delegationCid, " Alice  Chen ");
    expect((await discoverVoiceprintPeers(options)).peers[0].displayName).toBe("Alice Chen");
    expect((await discoverVoiceprintPeers(options)).peers[0].displayName).toBe("");
  });
});

describe("family discovery through the live matcher and committed naming pipeline", () => {
  for (const [index, scenario] of ["known", "unknown", "ambiguous", "revoked"].entries()) {
    test(`${scenario}: only a unique authenticated match earns voiceprint attribution`, async () => {
      const space = namingSpace();
      // Connector schema readiness is per DID; each SQLite space is a new account.
      const did = `did:pkh:eip155:1:0x${"a".repeat(39)}${index}`;
      Object.assign(space.tcw, { did });
      await space.note("call", CALL.slice(0, 2));
      const sr = TRANSCRIPTION_SAMPLE_RATE;
      const pcm = new Float32Array(sr * 20).fill(0.125);
      const get = space.tcw.kv.get.bind(space.tcw.kv);
      Object.assign(space.tcw.kv, { get: async (key: string, options?: { binary?: boolean }) => {
        const res = await get(key);
        if (res.ok && options?.binary && res.data.data instanceof Blob) {
          return { ok: true, data: { data: new Uint8Array(await res.data.data.arrayBuffer()) } };
        }
        return res;
      } });
      await putAudio(space.tcw.kv, audioBaseKey(VOICE_NOTE_SOURCE, "call"),
        blobPartSource(new Blob([encodeWavPcm16(pcm, sr)])), { fileName: "call.wav", mimeType: "audio/wav" });
      await saveVoiceprintDelegation(space.tcw, legacy);
      const calls: string[] = [];
      const grants: string[] = [];
      const clips: number[] = [];
      const matcher = createLiveVoiceprintMatcher({
        tcw: space.tcw, openkeyApiUrl, now: () => nowMs, getAuthToken: async () => "fixture",
        decode: async () => ({ sampleRate: sr, channels: [pcm.slice(), pcm.slice()] }),
        embed: async (clip) => { clips.push(clip.length); return "fixture-probe"; },
        fetchImpl: (async (url: string, init: RequestInit) => {
          calls.push(url);
          if (new Headers(init.headers).get("authorization") !== "Bearer fixture") return new Response(null, { status: 401 });
          if (url === `${links}/family-grants`) return Response.json({ ...discovered, requesterDid: did, grants: [grant, second] });
          const { delegationCid } = JSON.parse(String(init.body));
          grants.push(delegationCid);
          if (scenario === "revoked") return new Response(null, { status: 403 });
          return Response.json({ match: scenario === "ambiguous" || (scenario === "known" && delegationCid === grant.delegationCid) });
        }) as typeof fetch,
      });
      const reply = JSON.stringify({ speakers: JSON.parse(CALL_REPLY).speakers.slice(0, 2) });
      let transcriptReads = 0;
      const runner = createNamingRunner({ tcw: space.tcw, automatic: async () => true, matchVoiceprints: matcher,
        read: async () => { transcriptReads++; return { replies: [reply, reply, reply], paywall: false }; } });
      try {
        runner.suggest("call");
        await runner.idle();
        const saved = space.metadata("call").speaker_name_suggestions as NameSuggestions;
        expect(clips).toEqual([14 * sr]);
        expect(calls).toEqual([`${links}/family-grants`, ...Array(2).fill(`${openkeyApiUrl}/api/biometrics/match`)]);
        expect(grants.sort()).toEqual([grant.delegationCid, second.delegationCid]);
        expect(transcriptReads).toBe(scenario === "known" ? 0 : 1);
        expect(saved.names["Speaker 1"]).toMatchObject({ name: "Alice Chen", basis: scenario === "known" ? "voiceprint" : "self-introduction" });
        expect(saved.model === "voiceprint").toBe(scenario === "known");
      } finally {
        runner.cancelAll();
        space.sqlite.close();
      }
    });
  }
});
