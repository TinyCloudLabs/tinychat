import { afterEach, describe, expect, test } from "bun:test";
import {
  CALENDAR_LINK_KEY,
  linkedCalendarLink,
  parseCalendarLink,
  type CalendarLink,
  type GoogleCalendarAttendee,
  type GoogleCalendarEvent,
} from "@tinyboilerplate/core";

import type { ChatMessage } from "@/lib/chatApi";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";

import { inviteeSuggestion } from "./inviteeSuggestion";
import { readNameSuggestions, type NameSuggestions } from "./nameSuggestions";
import { buildNamingPrompt, NAMING_SYSTEM_PROMPT } from "./namingPrompt";
import { createNamingRunner } from "./namingRunner";
import { CALL, CALL_REPLY, namingSpace } from "./namingSpace.fixture";
import { agreeOnNames, VOICEPRINT_BASIS } from "./parseNaming";
import {
  extractVoiceprintMatches,
  MAX_VOICEPRINT_CANDIDATES,
  reconcileCascadeNames,
  selectVoiceprintCandidates,
  type VoiceprintDelegationRef,
  type VoiceprintMatcher,
} from "./voiceprintCascade";
import { createPtxVoiceprintMatcher } from "./voiceprintMatchClient";

const sentence = (speaker_name: string, start_time: number, end_time: number, text: string, channel = 1, speaker_id = "spk"): FirefliesSentence => ({
  index: start_time,
  speaker_id,
  speaker_name,
  text,
  start_time,
  end_time,
  channel,
});

const GROUP_CALL: FirefliesSentence[] = [
  sentence("Me", 0, 15, "Hey everyone, thanks for hopping on today.", 0, "ch0"),
  sentence("Them 1", 15, 35, "Good to be here, let's walk through the launch plan.", 1, "spk1"),
  sentence("Them 2", 35, 55, "Sounds great, I brought the municipal notes from Berlin.", 1, "spk2"),
];

const calEvent = (attendees: GoogleCalendarAttendee[], id = "evt-group-1", summary = "TinyCloud x Coman Sync"): GoogleCalendarEvent => ({
  id,
  status: "confirmed",
  summary,
  start: { dateTime: "2026-12-08T10:00:00Z" },
  end: { dateTime: "2026-12-08T10:30:00Z" },
  attendees,
});

const linked = (attendees: GoogleCalendarAttendee[], id = "evt-group-1"): CalendarLink =>
  parseCalendarLink(JSON.parse(JSON.stringify(linkedCalendarLink(calEvent(attendees, id), "user", "2026-12-08T11:00:00Z"))))!;

afterEach(() => {
  delete import.meta.env.VITE_CALENDAR_LINKING;
  delete import.meta.env.VITE_BIOMETRICS_VOICEPRINTS;
});

describe("selectVoiceprintCandidates", () => {
  test("prioritizes call/calendar names, deduplicates delegateIds, and caps at 30", () => {
    const delegations: VoiceprintDelegationRef[] = Array.from({ length: 45 }, (_, i) => ({
      delegateId: `dlg-${i}`,
      displayName: `Contact ${i}`,
      lastUsedAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`,
    }));
    delegations.push(
      { delegateId: "dlg-hunter", displayName: "Hunter Horsfall", lastUsedAt: "2026-01-01T00:00:00Z" },
      { delegateId: "dlg-sam", displayName: "Samuel Gbafa", lastUsedAt: "2026-01-02T00:00:00Z" },
      { delegateId: "dlg-hunter", displayName: "Hunter Horsfall Duplicate", lastUsedAt: "2026-12-08T00:00:00Z" },
    );

    const selected = selectVoiceprintCandidates(delegations, ["Samuel Gbafa", "Hunter Horsfall"]);
    expect(selected).toHaveLength(MAX_VOICEPRINT_CANDIDATES);
    expect(selected[0]!.delegateId).toBe("dlg-sam");
    expect(selected[1]!.delegateId).toBe("dlg-hunter");
    expect(new Set(selected.map((d) => d.delegateId)).size).toBe(MAX_VOICEPRINT_CANDIDATES);
  });
});

describe("extractVoiceprintMatches & reconcileCascadeNames", () => {
  test("extracts matched labels, records abstained merged clusters, and flags duplicate delegates", () => {
    const eligible = new Set(["Them 1", "Them 2", "Them 3"]);
    const extracted = extractVoiceprintMatches([
      { track_id: "Them 1", delegate_id: "dlg-h", display_name: "Hunter Horsfall", confidence: 0.91, matched: true, abstained: false },
      { track_id: "Them 2", delegate_id: null, display_name: null, confidence: 0.85, matched: false, abstained: true },
      { track_id: "Them 3", delegate_id: "dlg-h", display_name: "Hunter Horsfall", confidence: 0.88, matched: true, abstained: false },
      { track_id: "Me", delegate_id: "dlg-r", display_name: "Roman Svistel", confidence: 0.96, matched: true, abstained: false },
    ], eligible);

    expect(extracted.matched).toEqual({
      "Them 1": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" },
      "Them 3": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" },
    });
    expect(extracted.abstainedLabels).toEqual(new Set(["Them 2"]));
    expect(extracted.duplicateDelegates.get("dlg-h")).toEqual(["Them 1", "Them 3"]);
  });

  test("reconcileCascadeNames abstains on strong verbatim conflict and blocks weak inferred guesses on merged clusters", () => {
    const result = reconcileCascadeNames({
      voiceprintNames: {
        "Them 1": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" },
        "Them 2": { name: "Samuel Gbafa", basis: VOICEPRINT_BASIS, quote: "" },
      },
      llmNames: {
        "Them 1": { name: "Charlie Fisher", basis: "inferred", quote: "as Charlie mentioned" },
        "Them 2": { name: "Ola Dev", basis: "self-introduction", quote: "I'm Ola Dev" },
        "Them 3": { name: "Clara Weber", basis: "inferred", quote: "Clara worked on it" },
        "Them 4": { name: "Clara Weber", basis: "introduced", quote: "Here is Clara Weber" },
      },
      calendarGuest: null,
      abstainedLabels: new Set(["Them 3"]),
    });

    expect(result).toEqual({
      "Them 1": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" },
      "Them 4": { name: "Clara Weber", basis: "introduced", quote: "Here is Clara Weber" },
    });
  });
});

describe("group-call Calendar elimination via knownSpeakers", () => {
  const groupLink = linked([
    { displayName: "Roman Svistel", responseStatus: "accepted", self: true },
    { displayName: "Hunter Horsfall", responseStatus: "accepted" },
    { displayName: "Charlie Fisher", responseStatus: "accepted" },
  ]);

  test("without knownSpeakers, a 3-person group call returns null", () => {
    expect(inviteeSuggestion(groupLink, null, GROUP_CALL)).toBeNull();
  });

  test("when voiceprint identifies N-1 remote speakers, Calendar suggests the 1 remaining accepted invitee", () => {
    expect(inviteeSuggestion(groupLink, null, GROUP_CALL, [], { "Them 1": "Hunter Horsfall" })).toEqual({
      label: "Them 2",
      name: "Charlie Fisher",
    });
  });

  test("does not eliminate when 2+ unknown invitees remain", () => {
    const fourPerson = linked([
      { displayName: "Roman Svistel", responseStatus: "accepted", self: true },
      { displayName: "Hunter Horsfall", responseStatus: "accepted" },
      { displayName: "Charlie Fisher", responseStatus: "accepted" },
      { displayName: "Clara Weber", responseStatus: "accepted" },
    ], "evt-group-2");
    expect(inviteeSuggestion(fourPerson, null, GROUP_CALL, [], { "Them 1": "Hunter Horsfall" })).toBeNull();
  });
});

describe("buildNamingPrompt grounded anchors & stored voiceprint basis", () => {
  test("annotates known speakers and removes them from unassigned candidates without changing system prompt", () => {
    const prompt = buildNamingPrompt(GROUP_CALL, ["Hunter Horsfall", "Charlie Fisher"], { "Them 1": "Hunter Horsfall" });
    expect(prompt.messages[0]!.content).toBe(NAMING_SYSTEM_PROMPT);
    const userMsg = prompt.messages[1]!.content as string;
    expect(userMsg).toContain("- Charlie Fisher");
    expect(userMsg).not.toContain("\n- Hunter Horsfall");
    expect(userMsg).toContain("(known speaker: Hunter Horsfall)");
  });

  test("readNameSuggestions preserves voiceprint basis while agreeOnNames blocks LLM-forged voiceprint basis", () => {
    const parsed = readNameSuggestions({
      speaker_name_suggestions: {
        hash: "h1",
        model: "voiceprint",
        at: "2026-12-08T00:00:00Z",
        names: { "Them 1": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" } },
        dismissed: [],
      },
    });
    expect(parsed?.names["Them 1"]?.basis).toBe(VOICEPRINT_BASIS);

    const prompt = buildNamingPrompt(CALL, ["Alice Chen"]);
    const forged = JSON.stringify({ speakers: [{ speaker: "S2", name: "Alice Chen", basis: VOICEPRINT_BASIS, quote: "I'm Alice Chen" }] });
    const outcome = agreeOnNames([forged, forged, forged], prompt, ["Alice Chen"], new Set(["Speaker 1"]));
    expect(outcome.ok && outcome.names["Speaker 1"]?.basis).toBe("inferred");
  });
});

describe("createNamingRunner voiceprint cascade", () => {
  test("flag off: ignores matchVoiceprints and runs Kimi normally", async () => {
    const space = namingSpace();
    await space.note("call", CALL);
    let vpCalled = 0;
    let llmCalls = 0;
    const runner = createNamingRunner({
      tcw: space.tcw,
      automatic: async () => true,
      voiceprintEnabled: () => false,
      matchVoiceprints: async () => { vpCalled++; return []; },
      read: async () => { llmCalls++; return { replies: [CALL_REPLY, CALL_REPLY, CALL_REPLY], paywall: false }; },
    });
    runner.consider("call");
    await runner.idle();
    expect(vpCalled).toBe(0);
    expect(llmCalls).toBe(1);
  });

  test("short-circuits Kimi completely (zero LLM credits) when voiceprints match all eligible speakers", async () => {
    const space = namingSpace();
    await space.note("call", CALL);
    let llmCalls = 0;
    let spent = 0;
    const matchVoiceprints: VoiceprintMatcher = async ({ eligibleLabels }) => {
      expect(eligibleLabels).toEqual(["Speaker 1", "Speaker 2"]);
      return [
        { track_id: "Speaker 1", delegate_id: "dlg-a", display_name: "Hunter Horsfall", confidence: 0.92, matched: true, abstained: false },
        { track_id: "Speaker 2", delegate_id: "dlg-b", display_name: "Samuel Gbafa", confidence: 0.90, matched: true, abstained: false },
      ];
    };
    const runner = createNamingRunner({
      tcw: space.tcw,
      automatic: async () => true,
      voiceprintEnabled: () => true,
      matchVoiceprints,
      onSpent: () => { spent++; },
      read: async () => { llmCalls++; return { replies: [], paywall: false }; },
    });
    runner.consider("call");
    await runner.idle();
    expect(llmCalls).toBe(0);
    expect(spent).toBe(0);
    const saved = space.metadata("call").speaker_name_suggestions as NameSuggestions;
    expect(saved.model).toBe("voiceprint");
    expect(saved.names).toEqual({
      "Speaker 1": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" },
      "Speaker 2": { name: "Samuel Gbafa", basis: VOICEPRINT_BASIS, quote: "" },
    });
  });

  test("short-circuits Kimi on a 3-person meeting when voiceprint + Calendar N-1 elimination cover everyone", async () => {
    import.meta.env.VITE_CALENDAR_LINKING = "true";
    const space = namingSpace();
    await space.note("group-call", GROUP_CALL);
    const link = linked([
      { displayName: "Roman Svistel", responseStatus: "accepted", self: true },
      { displayName: "Hunter Horsfall", responseStatus: "accepted" },
      { displayName: "Charlie Fisher", responseStatus: "accepted" },
    ], "evt-3p");
    space.sqlite
      .prepare(`UPDATE connector_meeting SET metadata = json_set(metadata, '$.${CALENDAR_LINK_KEY}', json(?)) WHERE source_id = ?`)
      .run(JSON.stringify(link), "group-call");

    let llmCalls = 0;
    const runner = createNamingRunner({
      tcw: space.tcw,
      automatic: async () => true,
      voiceprintEnabled: () => true,
      matchVoiceprints: async () => [
        { track_id: "Them 1", delegate_id: "dlg-h", display_name: "Hunter Horsfall", confidence: 0.91, matched: true, abstained: false },
        { track_id: "Them 2", delegate_id: null, display_name: null, confidence: 0.22, matched: false, abstained: false },
      ],
      read: async () => { llmCalls++; return { replies: [], paywall: false }; },
    });
    runner.consider("group-call");
    await runner.idle();
    expect(llmCalls).toBe(0);
    const saved = space.metadata("group-call").speaker_name_suggestions as NameSuggestions;
    expect(saved.names).toEqual({
      "Them 1": { name: "Hunter Horsfall", basis: VOICEPRINT_BASIS, quote: "" },
    });
  });

  test("passes voiceprint-matched speaker as anchor to Kimi for remaining unknown guest and merges both", async () => {
    const space = namingSpace();
    await space.note("call", CALL);
    const prompts: ChatMessage[][] = [];
    const guestReply = JSON.stringify({
      speakers: [
        { speaker: "S1", name: "null", basis: "none", quote: "" },
        { speaker: "S2", name: "Alice Chen", basis: "self-introduction", quote: "I'm Alice Chen" },
        { speaker: "S3", name: "Bob Stone", basis: "self-introduction", quote: "this is Bob Stone" },
      ],
    });
    const runner = createNamingRunner({
      tcw: space.tcw,
      automatic: async () => true,
      voiceprintEnabled: () => true,
      matchVoiceprints: async () => [
        { track_id: "Speaker 1", delegate_id: "dlg-a", display_name: "Alice Chen", confidence: 0.89, matched: true, abstained: false },
        { track_id: "Speaker 2", delegate_id: null, display_name: null, confidence: 0.19, matched: false, abstained: false },
      ],
      read: async (messages) => {
        prompts.push(messages);
        return { replies: [guestReply, guestReply, guestReply], paywall: false };
      },
    });
    runner.consider("call");
    await runner.idle();
    expect(prompts).toHaveLength(1);
    expect(String(prompts[0]![1]!.content)).toContain("(known speaker: Alice Chen)");
    const saved = space.metadata("call").speaker_name_suggestions as NameSuggestions;
    expect(saved.names["Speaker 1"]).toEqual({ name: "Alice Chen", basis: VOICEPRINT_BASIS, quote: "" });
    expect(saved.names["Speaker 2"]).toEqual({ name: "Bob Stone", basis: "self-introduction", quote: "this is Bob Stone" });
  });

  test("fails open to Kimi when matchVoiceprints throws transiently", async () => {
    const space = namingSpace();
    await space.note("call", CALL);
    let llmCalls = 0;
    const runner = createNamingRunner({
      tcw: space.tcw,
      automatic: async () => true,
      voiceprintEnabled: () => true,
      matchVoiceprints: async () => { throw new Error("ptx offline"); },
      read: async () => { llmCalls++; return { replies: [CALL_REPLY, CALL_REPLY, CALL_REPLY], paywall: false }; },
    });
    runner.consider("call");
    await runner.idle();
    expect(llmCalls).toBe(1);
    const saved = space.metadata("call").speaker_name_suggestions as NameSuggestions;
    expect(saved.names["Speaker 1"]?.name).toBe("Alice Chen");
  });
});

describe("createPtxVoiceprintMatcher", () => {
  test("posts prioritized <=30 candidates directly to PTX /v1/biometrics/voiceprint/match, strips extra fields, and handles 404 disabled", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody: { tracks: { track_id: string; audio_b64: string }[]; candidates: { delegate_id: string; display_name: string }[] } | null = null;

    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
      seenBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({
        model_id: "nemo-en-titanet-small",
        model_version: "1",
        results: [
          {
            track_id: "Them 1",
            delegate_id: "dlg-hunter",
            display_name: "Hunter Horsfall",
            confidence: 0.91,
            matched: true,
            abstained: false,
            unexpected_extra_field: "must-be-stripped",
          },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const matcher = createPtxVoiceprintMatcher({
      ptxOrigin: "https://ptx.tinycloud.xyz/",
      getAuthToken: async () => "tc_live_bio_token",
      loadDelegations: async () => [
        ...Array.from({ length: 35 }, (_, i) => ({
          delegateId: `dlg-${i}`,
          displayName: `Contact ${i}`,
          voiceprint: { schema: "tinycloud.biometrics.voiceprint/v1", id: i },
        })),
        { delegateId: "dlg-hunter", displayName: "Hunter Horsfall", voiceprint: { schema: "tinycloud.biometrics.voiceprint/v1", id: "h" } },
      ],
      loadTracks: async () => ({
        tracks: [{ track_id: "Them 1", track_mode: "isolated_opted_in", encoding: "pcm_s16le", sample_rate: 16000, audio_b64: "AAAA" }],
      }),
      fetchImpl: fakeFetch,
    });

    const results = await matcher(
      { sourceId: "note-1", eligibleLabels: ["Them 1"], candidateNames: ["Hunter Horsfall"] },
      new AbortController().signal,
    );

    expect(seenUrl).toBe("https://ptx.tinycloud.xyz/v1/biometrics/voiceprint/match");
    expect(seenAuth).toBe("Bearer tc_live_bio_token");
    expect(seenBody!.candidates).toHaveLength(30);
    expect(seenBody!.candidates[0]!.delegate_id).toBe("dlg-hunter");
    expect(results).toEqual([
      { track_id: "Them 1", delegate_id: "dlg-hunter", display_name: "Hunter Horsfall", confidence: 0.91, matched: true, abstained: false },
    ]);

    // 404 biometrics_disabled returns [] cleanly (lets Calendar + Kimi take over).
    const disabledMatcher = createPtxVoiceprintMatcher({
      ptxOrigin: "https://ptx.tinycloud.xyz",
      getAuthToken: async () => "tc_live_bio_token",
      loadDelegations: async () => [{ delegateId: "dlg-hunter", displayName: "Hunter Horsfall", voiceprint: {} }],
      loadTracks: async () => ({
        tracks: [{ track_id: "Them 1", track_mode: "isolated_opted_in", encoding: "pcm_s16le", sample_rate: 16000, audio_b64: "AAAA" }],
      }),
      fetchImpl: (async () => new Response(JSON.stringify({ error: "biometrics_disabled" }), { status: 404 })) as unknown as typeof fetch,
    });
    expect(await disabledMatcher({ sourceId: "note-1", eligibleLabels: ["Them 1"], candidateNames: [] }, new AbortController().signal)).toEqual([]);
  });

  test("encodes speaker labels containing spaces to collision-free PTX REF wire IDs and maps responses back", async () => {
    const PTX_REF = /^[A-Za-z0-9._:-]{1,128}$/;
    let sentTrackIds: string[] = [];

    const echoingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { tracks: { track_id: string }[] };
      sentTrackIds = body.tracks.map((t) => t.track_id);
      return new Response(JSON.stringify({
        model_id: "nemo-en-titanet-small",
        model_version: "1",
        results: body.tracks.map((t, idx) => ({
          track_id: t.track_id,
          delegate_id: idx === 0 ? "dlg-hunter" : "dlg-roman",
          display_name: idx === 0 ? "Hunter Horsfall" : "Roman Svistel",
          confidence: 0.88,
          matched: true,
          abstained: false,
        })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const matcher = createPtxVoiceprintMatcher({
      ptxOrigin: "https://ptx.tinycloud.xyz",
      getAuthToken: async () => "tc_live_bio_token",
      loadDelegations: async () => [
        { delegateId: "dlg-hunter", displayName: "Hunter Horsfall", voiceprint: { schema: "tinycloud.biometrics.voiceprint/v1" } },
      ],
      loadTracks: async () => ({
        tracks: [
          { track_id: "Them 1", track_mode: "isolated_opted_in", encoding: "wav", sample_rate: 16000, audio_b64: "AAAA" },
          { track_id: "track_0", track_mode: "isolated_opted_in", encoding: "wav", sample_rate: 16000, audio_b64: "BBBB" },
        ],
      }),
      fetchImpl: echoingFetch,
    });

    const results = await matcher(
      { sourceId: "note-2", eligibleLabels: ["Them 1", "track_0"], candidateNames: [] },
      new AbortController().signal,
    );

    expect(sentTrackIds).toHaveLength(2);
    expect(new Set(sentTrackIds).size).toBe(2);
    for (const id of sentTrackIds) expect(PTX_REF.test(id)).toBe(true);
    expect(sentTrackIds[0]).toBe("track_1");
    expect(sentTrackIds[1]).toBe("track_0");
    expect(results.map((r) => ({ track_id: r.track_id, display_name: r.display_name }))).toEqual([
      { track_id: "Them 1", display_name: "Hunter Horsfall" },
      { track_id: "track_0", display_name: "Roman Svistel" },
    ]);
  });
});
