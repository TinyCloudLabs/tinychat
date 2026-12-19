import { expect, test } from "bun:test";
import type * as VoiceprintAuth from "./voiceprintAuth";
import { installDom } from "@/test/dom";

// Platform and OAuth registration are selected once at module load. Keep the
// synthetic Mac bridge and offline provider in their own process.
if (!process.env.ONE_RENEWAL_TEST_CHILD) {
  test("cold voiceprint authorization through the recording pipeline", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, ONE_RENEWAL_TEST_CHILD: "1", VITE_BIOMETRICS_VOICEPRINTS: "true",
        VITE_BIOMETRICS_VOICEPRINT_FAMILY: "true" }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    expect(status, out + err).toBe(0);
  }, 20_000);
} else {
  installDom({});
  Object.defineProperty(globalThis, "location", { value: new URL("tauri://localhost") });
  let slot: string | null = null;
  let blocked = false;
  let onAuthorize: (() => void) | undefined;
  Object.assign(window, { __TAURI_INTERNALS__: { async invoke(command: string, args: { value: string }) {
    if (command === "voiceprint_oauth_authorize") { onAuthorize?.(); return "code"; }
    if (blocked) throw new Error("sensitive platform error");
    if (command === "voiceprint_renewal_read") return slot;
    if (command === "voiceprint_renewal_write") { slot = args.value; return; }
    if (command === "voiceprint_renewal_clear") { slot = null; return; }
    throw new Error("Unexpected command");
  } } });
  const { beginStorageAccountSession, endStorageAccountSession } = await import("../storageStatus");
  const { clearSignedOutAccountStorage } = await import("../signOutLocalData");
  const { disconnectVoiceprints, generation } = await import("./voiceprintSession");
  const { connectVoiceprints, getVoiceprintToken, voiceprintFetch } = await import("./voiceprintAuth");
  const { createLiveVoiceprintMatcher } = await import("./voiceprintLiveMatcher");
  const { createNamingRunner } = await import("./namingRunner");
  const { namingSpace, CALL } = await import("./namingSpace.fixture");
  const { audioBaseKey, blobPartSource, putAudio } = await import("../audio/audioStore");
  const { encodeWavPcm16, TRANSCRIPTION_SAMPLE_RATE: sr } = await import("../voiceNotes/voiceNoteAudio");
  const { VOICE_NOTE_SOURCE } = await import("../voiceNotes/voiceNoteStore");
  const api = "https://api.openkey.so";
  const client = "ok_8612b49215b1b22710ddb40f4a6d1828";
  const peer = { delegationCid: "grant-alice", ownerDid: `did:pkh:eip155:1:0x${"b".repeat(40)}`,
    optionalDisplayName: "Alice Chen", purpose: "voiceprint_peer_match", expiresAt: "2099-01-01T00:00:00Z" };
  const { tcw, note, metadata, sqlite } = namingSpace();
  const did = `did:pkh:eip155:1:0x${"a".repeat(40)}`;
  Object.assign(tcw, { did });
  const start = () => beginStorageAccountSession(tcw, did, null);
  const get = () => getVoiceprintToken(tcw, api);
  let identity = did;
  let refresh = "";
  let spends = 0;
  let probes = 0;
  let active = true;
  let outcome = "known";
  let duringRefresh: (() => void) | undefined;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (init?.credentials !== "omit" || init.redirect !== "error" || init.cache !== "no-store") throw new Error("unsafe request");
    const params = new URLSearchParams(String(init.body));
    if (url.endsWith("/renewal-status")) return Response.json({ active: params.get("refresh_token") === refresh });
    if (url === `${api}/api/auth/oauth2/token`) {
      if (params.get("client_id") !== client) throw new Error("wrong client");
      if (params.get("grant_type") === "refresh_token") {
        spends++;
        if (outcome === "offline") throw new Error("offline");
        if (outcome === "denied" || params.get("refresh_token") !== refresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
        duringRefresh?.();
      }
      refresh = crypto.randomUUID();
      if (outcome === "lost") throw new Error("response lost");
      return Response.json({ access_token: `access-${spends}`, expires_in: 300, refresh_token: refresh });
    }
    if (new Headers(init.headers).get("authorization") !== `Bearer access-${spends}`) return Response.json({}, { status: 401 });
    if (url.endsWith("/family-grants")) return Response.json({ familyScope: "tinycloud-one/v1", requesterDid: identity, canInvite: true, grants: [peer] });
    if (url.endsWith("/match")) {
      probes++;
      if (!active) return Response.json({}, { status: 403 });
      return Response.json({ match: outcome === "known" });
    }
    throw new Error("Unexpected network request");
  }) as typeof fetch;

  // Reload the module without retaining any access or in-flight promise.
  const cold = async (n: string) => import(`./voiceprintAuth.ts?restart=${n}`) as Promise<typeof VoiceprintAuth>;
  test("first automatic naming with no identity clues uses restored access, not calendar or transcript evidence", async () => {
    start();
    await connectVoiceprints(tcw, api);
    expect(slot).not.toContain("access-");
    expect(JSON.stringify(localStorage)).not.toContain(refresh);
    const pcm = new Float32Array(sr * 20).fill(0.125);
    const read = tcw.kv.get.bind(tcw.kv);
    Object.assign(tcw.kv, { async get(key: string, options?: { binary?: boolean }) {
      const res = await read(key);
      if (res.ok && options?.binary && res.data.data instanceof Blob) res.data.data = new Uint8Array(await res.data.data.arrayBuffer());
      return res;
    } });
    const nullReply = JSON.stringify({ speakers: ["S1", "S2"].map(speaker => ({ speaker, name: "null", basis: "none", quote: "" })) });
    for (const kind of ["known", "unknown", "revoked"]) {
      active = kind !== "revoked";
      outcome = kind;
      const auth = await cold(kind);
      const previous = refresh;
      await note(kind, [CALL[0]!, { ...CALL[1]!, text: "We should review the schedule before the meeting." }]);
      await putAudio(tcw.kv, audioBaseKey(VOICE_NOTE_SOURCE, kind), blobPartSource(new Blob([encodeWavPcm16(pcm, sr)])),
        { fileName: "call.wav", mimeType: "audio/wav" });
      const matcher = createLiveVoiceprintMatcher({ tcw, openkeyApiUrl: api,
        getAuthToken: () => auth.getVoiceprintToken(tcw, api),
        fetchImpl: ((url, init) => auth.voiceprintFetch(tcw, String(url), init!)) as typeof fetch,
        decode: async () => ({ sampleRate: sr, channels: [pcm.slice(), pcm.slice()] }), embed: async () => "synthetic" });
      const runner = createNamingRunner({ tcw, automatic: async () => true, matchVoiceprints: matcher,
        read: async () => ({ replies: [nullReply, nullReply, nullReply], paywall: false }) });
      const before = probes;
      runner.consider(kind);
      await runner.idle();
      runner.cancelAll();
      expect(probes).toBe(before + 1);
      expect(refresh).not.toEqual(previous);
      expect(JSON.parse(slot!).refresh).toBe(refresh);
      const saved = metadata(kind).speaker_name_suggestions as { names: Record<string, unknown> };
      if (kind === "known") expect(saved.names["Speaker 1"]).toMatchObject({ name: "Alice Chen", basis: "voiceprint" });
      else expect(saved.names).toEqual({});
      expect(await auth.getVoiceprintToken(tcw, api)).toBe(`access-${spends}`);
    }
    sqlite.close();
  });

  test("expiry, single flight, offline recovery, failed storage, denial and a lost successful rotation", async () => {
    start();
    outcome = "known";
    await connectVoiceprints(tcw, api);
    const before = spends;
    const now = Date.now;
    Date.now = () => now() + 301_000;
    try {
      outcome = "offline";
      await expect(Promise.all([get(), get(), get()])).rejects.toThrow("connection");
      expect(spends).toBe(before + 1);
      blocked = true;
      await expect(get()).rejects.toThrow("Protected voiceprint storage");
      blocked = false;
      outcome = "known";
      const tokens = await Promise.all([get(), get(), get()]);
      expect(tokens).toEqual(Array(3).fill(`access-${before + 2}`));
    } finally { Date.now = now; }
    outcome = "lost";
    await expect((await cold("loss")).getVoiceprintToken(tcw, api)).rejects.toThrow("connection");
    const afterLoss = spends;
    expect(await (await cold("after-loss")).getVoiceprintToken(tcw, api)).toBeNull();
    expect(spends).toBe(afterLoss);
    expect(slot).toBeNull();
    outcome = "denied";
    await connectVoiceprints(tcw, api);
    expect(await (await cold("denied")).getVoiceprintToken(tcw, api)).toBeNull();
    expect(await get()).toBeNull();
    expect(slot).toBeNull();
  });

  test("disconnect fences an outstanding refresh and a failed protected write never establishes access", async () => {
    start();
    outcome = "known";
    blocked = true;
    await expect(connectVoiceprints(tcw, api)).rejects.toThrow("Protected voiceprint storage");
    blocked = false;
    expect(await get()).toBeNull();
    await connectVoiceprints(tcw, api);
    let removal: Promise<boolean> | undefined;
    duringRefresh = () => { removal = disconnectVoiceprints(); };
    expect(await (await cold("disconnect")).getVoiceprintToken(tcw, api)).toBeNull();
    expect(await removal).toBe(true);
    duringRefresh = undefined;
    expect(await get()).toBeNull();
    expect(slot).toBeNull();
  });

  test("wrong binding, changed wallet, switch during rotation, sign-out and late consent cannot authorize probes", async () => {
    start();
    outcome = "known";
    await connectVoiceprints(tcw, api);
    const good = slot;
    const before = spends;
    for (const patch of [{ did: peer.ownerDid }, { issuer: "https://other.invalid" }, { client: "legacy" }, { generation: "elsewhere" }]) {
      slot = JSON.stringify({ ...JSON.parse(good!), ...patch });
      expect(await (await cold(Object.keys(patch)[0]!)).getVoiceprintToken(tcw, api)).toBeNull();
    }
    expect(await getVoiceprintToken(tcw, "https://other.invalid")).toBeNull();
    expect(spends).toBe(before);
    slot = good;
    identity = peer.ownerDid;
    const other = await cold("mismatch");
    const sent = probes;
    await expect(other.voiceprintFetch(tcw, `${api}/api/biometrics/match`, {})).rejects.toThrow();
    expect(probes).toBe(sent);
    expect(slot).toBeNull();
    identity = did;
    await connectVoiceprints(tcw, api);
    duringRefresh = () => beginStorageAccountSession({}, peer.ownerDid, null);
    expect(await (await cold("switch")).getVoiceprintToken(tcw, api)).toBeNull();
    expect(slot).toBeNull();
    duringRefresh = undefined;
    start();
    await connectVoiceprints(tcw, api);
    const original = generation();
    endStorageAccountSession();
    clearSignedOutAccountStorage("everything", { space: null, did, address: did.split(":").at(-1)! });
    expect(generation()).not.toBe(original);
    start();
    expect(await get()).toBeNull();
    onAuthorize = () => { void disconnectVoiceprints(); };
    await expect(connectVoiceprints(tcw, api)).rejects.toThrow("cancelled");
    await expect(voiceprintFetch(tcw, `${api}/api/biometrics/match`, {})).rejects.toThrow();
    expect(probes).toBe(sent);
    expect(slot).toBeNull();
  });
}
