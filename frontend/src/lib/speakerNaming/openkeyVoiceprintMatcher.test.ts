import { describe, expect, test } from "bun:test";
import { createNamingRunner } from "./namingRunner";
import { CALL, namingSpace } from "./namingSpace.fixture";
import type { NameSuggestions } from "./nameSuggestions";
import { createOpenKeyVoiceprintMatcher } from "./voiceprintMatchClient";

const request = { sourceId: "call", eligibleLabels: ["Speaker 1", "Speaker 2"], candidateNames: ["Bob Stone"] };
const peers = ["Alice Chen", "Bob Stone"].map((displayName, i) => ({
  delegateId: `grant-${i}`, displayName, expiresAt: "2031-02-01T00:00:00Z", ownerDid: `did:test:${i}`,
}));
const probe = Buffer.alloc(192 * 4, 17).toString("base64");

function scenario(...answers: (boolean | number | Error | Response)[]) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const tracks = request.eligibleLabels.map((track_id, index) => ({ track_id, pcm: Float32Array.of(index + 1) }));
  const embedded: number[] = [];
  const mismatches: string[] = [];
  const matcher = createOpenKeyVoiceprintMatcher({
    openkeyApiUrl: "https://api.openkey.so/",
    getAuthToken: async () => "access",
    loadDelegations: async () => peers,
    loadTracks: async () => ({ tracks }),
    embed: async (pcm) => { embedded.push(pcm[0]); return probe; },
    onModelMismatch: (id) => mismatches.push(id),
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(String(init.body)) });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      if (answer instanceof Response) return answer;
      if (typeof answer === "number") return new Response(null, { status: answer });
      return Response.json({ match: answer, display_name: "Untrusted" });
    }) as unknown as typeof fetch,
  });
  return { matcher, calls, tracks, embedded, mismatches };
}

describe("OpenKey voiceprint matching", () => {
  test("sends one strict request per eligible pair, ranks hints first and never reuses a matched peer", async () => {
    const { matcher, calls, tracks, embedded } = scenario(true, false, true);
    const rows = await matcher(request, new AbortController().signal);
    expect(embedded).toEqual([1, 2]);
    expect(tracks.map(({ pcm }) => pcm[0])).toEqual([0, 0]);
    expect(calls.map(({ body }) => body.delegationCid)).toEqual(["grant-1", "grant-0", "grant-0"]);
    for (const { url, init, body } of calls) {
      expect(url).toBe("https://api.openkey.so/api/biometrics/match");
      expect(init.method).toBe("POST");
      expect(init.credentials).toBe("omit");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer access");
      expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
      expect(body).toEqual({ delegationCid: body.delegationCid, embedding_fp32_b64: probe, dim: 192, model_id: "nemo-titanet-large" });
    }
    expect(rows.map((row) => [row.track_id, row.display_name])).toEqual([["Speaker 1", "Bob Stone"], ["Speaker 2", "Alice Chen"]]);
  });

  test("an unknown speaker gets no biometric name, including after a revoked grant", async () => {
    const { matcher, calls } = scenario(false, false, 403, false);
    expect(await matcher(request, new AbortController().signal)).toEqual([]);
    expect(calls.map(({ body }) => body.delegationCid)).toEqual(["grant-1", "grant-0", "grant-1", "grant-0"]);
  });

  test("abstains on a merged cluster without consuming either candidate", async () => {
    const { matcher, calls } = scenario(true, true, true, false);
    const rows = await matcher(request, new AbortController().signal);
    expect(rows[0]).toEqual({ track_id: "Speaker 1", matched: false, abstained: true, display_name: null, delegate_id: null });
    expect(rows[1]?.display_name).toBe("Bob Stone");
    expect(calls).toHaveLength(4);
  });

  for (const status of [403, 409, 422]) {
    test(`skips an unavailable grant (${status}) and tries other peers`, async () => {
      const { matcher, calls, mismatches } = scenario(status, false, true);
      const rows = await matcher(request, new AbortController().signal);
      expect(calls.map(({ body }) => body.delegationCid)).toEqual(["grant-1", "grant-0", "grant-0"]);
      expect(rows.map((row) => row.display_name)).toEqual(["Alice Chen"]);
      expect(mismatches).toEqual(status === 422 ? ["grant-1"] : []);
    });
  }

  test("a grant issued to another requester does not block the rest of the address book", async () => {
    const { matcher } = scenario(Response.json({ error: "delegation_not_found" }, { status: 404 }), true);
    const rows = await matcher(request, new AbortController().signal);
    expect(rows.map((row) => row.display_name)).toEqual(["Alice Chen"]);
  });

  for (const stop of [429, 503, 404, new Error("offline")]) {
    test(`stops on ${stop} without committing a partial hit or leaking unprocessed audio`, async () => {
      const { matcher, calls, tracks, embedded } = scenario(true, stop, true);
      expect(await matcher(request, new AbortController().signal)).toEqual([]);
      expect(calls).toHaveLength(2);
      expect(embedded).toEqual([1]);
      expect(tracks.map(({ pcm }) => pcm[0])).toEqual([0, 0]);
    });
  }

  test("complete matches name a committed call without spending Kimi credits", async () => {
    const space = namingSpace();
    await space.note("call", CALL);
    const { matcher } = scenario(true, false, true);
    let reads = 0;
    let spent = 0;
    const runner = createNamingRunner({
      tcw: space.tcw, automatic: async () => true, voiceprintEnabled: () => true,
      matchVoiceprints: matcher, onSpent: () => { spent++; },
      read: async () => { reads++; return { replies: [], paywall: false }; },
    });
    runner.consider("call");
    await runner.idle();
    const saved = space.metadata("call").speaker_name_suggestions as NameSuggestions;
    expect(Object.values(saved.names).map((row) => row.name).sort()).toEqual(["Alice Chen", "Bob Stone"]);
    expect([reads, spent]).toEqual([0, 0]);
  });
});
