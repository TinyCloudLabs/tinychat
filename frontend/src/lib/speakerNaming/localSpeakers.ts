// Local-only identity evidence. Never convert an ASR estimate into an engine timestamp: the
// meeting-window matcher sees the independent CoreML speech turns, not words or transcript rows.
import { callRoster, type CallParticipants } from "@/capture/library/callParticipants";
import { isCallPersonLabel } from "@/capture/library/speakerNamesCopy";
import type { FirefliesSentence } from "../connectors/firefliesClient";
import { isPersonName } from "../meetingTitle";
import type { DiarizationTurn } from "../voiceNotes/channelDiarization";
import { assignCallSpeakers, parseSpeakingTimeline } from "../voiceNotes/desktop/callSpeakers";
import type { LocalTranscript } from "../voiceNotes/nativeVoiceNotes";
import type { ShownNameSuggestions } from "./nameSuggestions";
import type { SuggestedName } from "./parseNaming";

export function macTranscriptEngine(engine: unknown): engine is LocalTranscript["engine"] {
  return engine === "cohere-transcribe-2.0" || engine === "cohere-transcribe-2.0-nano" || engine === "apple-speech"
    || engine === "parakeet-tdt-110m-en" || engine === "whispercpp";
}

const personKey = (name: string) => name.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ");
// A direct opening statement, not a quotation, question, reported introduction, first name or substring.
const introduction = /^(?:(?:hi|hello|hey)(?: everyone| all| there)?[,!.]?\s+)?(?:my name is|i['’]m|i am)\s+([\p{L}][\p{L}\p{M}'’-]*(?:\s+[\p{L}][\p{L}\p{M}'’-]*){1,4})(?:[.!](?:\s|$)|$)/iu;
const introduces = /\b(?:my name is|i['’]m|i am)\s+/giu;
const localId = /^local:([A-Za-z0-9_-]{1,32})$/;

interface Evidence {
  speaker: string;
  people: Set<string>;
  clean: boolean;
  conflict: boolean;
  quote?: string;
  matches: number;
  lastEnd: number;
}

/** `turns` are the original, sorted channel-1 turns, before stray voices are folded or gaps filled. */
export function identifyLocalSpeakers(lines: readonly FirefliesSentence[], turns: readonly DiarizationTurn[],
  participants: CallParticipants, timeline: unknown, engine: LocalTranscript["engine"]): ShownNameSuggestions {
  const roster = callRoster(participants);
  if (!macTranscriptEngine(engine) || participants.truncated || !roster || roster.self.length !== 1 || roster.others.length < 2) return {};
  const parsed = parseSpeakingTimeline(timeline);
  if (timeline != null && (!parsed || parsed.app !== participants.app || (parsed.self && parsed.self !== roster.self[0]))) return {};
  const people = new Map<string, string>();
  const byName = new Map<string, string | null>();
  for (const { id, name } of participants.people) {
    const key = personKey(name);
    if (!isPersonName(name) || !roster.others.includes(id)) continue;
    people.set(id, name);
    byName.set(key, byName.has(key) ? null : id);
  }
  const labels = new Map<string, Evidence>();
  const speakers = new Map<string, Evidence>();
  const remote = lines.filter((line) => line.channel === 1 || isCallPersonLabel(line.speaker_name ?? ""));
  let first = 0;
  let previousEnd = -1;
  for (const [index, line] of remote.entries()) {
    const label = line.speaker_name ?? "";
    const speaker = localId.exec(line.speaker_id ?? "")?.[1];
    const { start_time: start, end_time: end } = line;
    if (!isCallPersonLabel(label) || !speaker || line.channel !== 1 || !Number.isFinite(start) || !Number.isFinite(end)
      || start < previousEnd || start < 0 || end <= start || line.attribution === "overlap" || line.source === "fallback") return {};
    previousEnd = end;
    let evidence = labels.get(label);
    if (evidence && evidence.speaker !== speaker) return {};
    if (!evidence) {
      if (speakers.has(speaker)) return {};
      evidence = { speaker, people: new Set(), clean: false, conflict: false, matches: 0, lastEnd: -1 };
      labels.set(label, evidence);
      speakers.set(speaker, evidence);
    }
    // Older notes can have a majority or even a nearest-neighbour label. Require a real, exclusive
    // stretch for that cluster. A mixed batch window cannot establish who said an introduction.
    while (first < turns.length && turns[first]!.end <= start) first++;
    let own = 0;
    let mixed = false;
    for (let i = first; i < turns.length && turns[i]!.start < end; i++) {
      const turn = turns[i]!;
      if (turn.end <= start) continue;
      if (turn.speaker !== speaker) mixed = true;
      else own += Math.min(end, turn.end) - Math.max(start, turn.start);
    }
    if (own === 0) evidence.conflict = true;
    if (mixed || own < 1.5 || line.timing === "unknown") continue;
    evidence.clean = true;
    const text = line.text.trim();
    const intro = introduction.exec(text);
    if (!intro) continue;
    const person = byName.get(personKey(intro[1]!));
    // A long turn can have been split into estimated pieces. A touching remote piece could
    // contain the actual speaker. Do not isolate a name using that artificial boundary.
    if (!person || (text.match(introduces)?.length ?? 0) !== 1 || /[“”"]/u.test(text)
      || remote[index - 1]?.end_time === start || remote[index + 1]?.start_time === end) {
      evidence.conflict = true;
      continue;
    }
    evidence.people.add(person);
    evidence.quote = intro[0].trim();
  }
  if (labels.size < 2 || labels.size > roster.others.length) return {};
  if (parsed && !parsed.truncated) {
    const segments = turns.map(({ start, end }) => ({ start: Math.round(start * 1000), end: Math.round(end * 1000),
      channel: 1 as const, speaker: "Them", text: "", timing: "engine" as const }));
    const matched = assignCallSpeakers({ segments, engine, timeline, roster, strictMeter: true });
    let until = -1;
    turns.forEach((turn, i) => {
      const overlapping = until > turn.start || (turns[i + 1]?.start ?? Infinity) < turn.end;
      until = Math.max(until, turn.end);
      const evidence = speakers.get(turn.speaker);
      const person = matched.segments[i]?.speakerId?.slice("call:".length);
      if (!evidence || overlapping || !person) return;
      evidence.people.add(person);
      // Independent, separated stretches, not two fragments of one speaking marker.
      if (turn.end - turn.start >= 1.5 && turn.start >= evidence.lastEnd + 1) evidence.matches++;
      evidence.lastEnd = turn.end;
    });
  }
  const claimed = new Set<string>();
  const duplicates = new Set<string>();
  for (const evidence of labels.values()) for (const person of evidence.people) {
    if (claimed.has(person)) duplicates.add(person);
    claimed.add(person);
  }
  const names: Record<string, SuggestedName> = {};
  for (const [label, evidence] of labels) {
    if (!evidence.clean || evidence.conflict || evidence.people.size !== 1) continue;
    const [person] = evidence.people;
    const name = people.get(person!);
    if (!name || duplicates.has(person!) || byName.get(personKey(name)) !== person) continue;
    if (evidence.matches >= 2) names[label] = { name, basis: "speaking-marker", quote: "" };
    else if (evidence.quote) names[label] = { name, basis: "self-introduction", quote: evidence.quote };
  }
  return names;
}
