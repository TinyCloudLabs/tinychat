import { expect, test } from "bun:test";
import { localTranscriptToSave } from "../voiceNotes/voiceNoteStore";
import { identifyLocalSpeakers } from "./localSpeakers";
import { people, turns, recording, timeline } from "./localSpeakers.fixture";

const lines = localTranscriptToSave(recording).sentences;
const identify = (input = lines, raw = turns, markers: unknown = null) => identifyLocalSpeakers(input, raw, people, markers, recording.engine);
const first = (text: string) => [{ ...lines[0]!, text }, ...lines.slice(1)];
const anonymous = lines.map((line) => ({ ...line, text: "Review the proposal." }));

test("coarse anonymous rows get identities from repeated independent acoustic intervals, not their order or word estimates", () => {
  expect(identify(anonymous)).toEqual({});
  const projected = identify(anonymous, turns, timeline);
  expect(projected).toEqual({ "Them 1": { name: "Dana Lee", basis: "speaking-marker", quote: "" },
    "Them 2": { name: "Alex Example", basis: "speaking-marker", quote: "" } });
  expect(identify(lines, turns, timeline)).toEqual(projected);
  expect(identify(anonymous, turns, { ...timeline, hidden: [[0, 20000]] })).toEqual({});
  expect(identify(anonymous, turns, { ...timeline, self_speaking: [[0, 60000]] })).toEqual({});
  expect(identify(anonymous, turns, { ...timeline, people: { ...timeline.people, a: timeline.people.d } })).toEqual({});
  expect(identify(anonymous, turns, { ...timeline, truncated: true })).toEqual({});
  expect(identify(anonymous, turns.map((turn) => ({ ...turn, start: turn.start + 60, end: turn.end + 60 })), timeline)).toEqual({});
});

test("exact self-introductions need an exclusive local speaker and a unique non-self call participant", () => {
  expect(identify()).toEqual({ "Them 1": { name: "Dana Lee", basis: "self-introduction", quote: "Hi, I’m Dana Lee." },
    "Them 2": { name: "Alex Example", basis: "self-introduction", quote: "My name is Alex Example." } });
  for (const text of ["I’m Dana.", "I'm Dana Lee's manager.", "You said, ‘I’m Dana Lee.’", "I'm Dana Lee?", "Thanks Dana Lee.",
    "I am Sam Sample.", "My name is Dana Lee. I'm Alex Example.", "My name is Someone Else.", "This is Dana Lee."]) {
    expect(identify(first(text))["Them 1"]).toBeUndefined();
  }
  expect(identify(lines, [])).toEqual({});
  expect(identify(lines, [turns[0]!, { speaker: "1", start: 5.5, end: 6 }, ...turns.slice(1)])["Them 1"]).toBeUndefined();
  expect(identifyLocalSpeakers(lines, turns, { ...people, truncated: true }, null, recording.engine)).toEqual({});
  expect(identifyLocalSpeakers(lines, turns, { ...people, people: [...people.people, { id: "dup", name: "DANA LEE" }] }, null, recording.engine)["Them 1"]).toBeUndefined();
  expect(identifyLocalSpeakers(lines, turns, people, timeline, "assemblyai")).toEqual({});
});

test("mixed labels, over-split clusters, and conflicts with a stronger signal abstain", () => {
  expect(identify(lines.map((line, i) => i === 2 ? { ...line, speaker_id: "local:1" } : line))).toEqual({});
  expect(identify(lines.map((line) => ({ ...line, speaker_id: "local:1" })))).toEqual({});
  expect(identify(lines.map((line) => ({ ...line, speaker_id: null })))).toEqual({});
  expect(identify(lines.map((line) => ({ ...line, attribution: "overlap" })))).toEqual({});
  expect(identify(first("I'm Alex Example."))).toEqual({});
  expect(identify(first("I'm Alex Example."), turns, timeline)).toEqual({});
  expect(identify(lines.map((line, index) => index === 2 ? { ...line, text: "My name is Alex Example." } : line))).toEqual({});
});
