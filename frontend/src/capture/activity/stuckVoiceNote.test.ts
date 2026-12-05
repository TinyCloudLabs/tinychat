import { expect, test } from "bun:test";
import { notePipeline, type NotePipelineInput } from "@/lib/voiceNotes/notePipeline";
import { activityForNote } from "./activitySelector";

test("a recovery marker yields a transcribe attention notification without exposing note data", () => {
  const input: NotePipelineInput = {
    device: "iphone", route: "off", hasNotesOrMoments: false, online: true,
    capture: { finalizing: false, issue: null },
    space: { saved: true, pending: null, lane: { busy: false, depth: 0 } },
    transcript: { inSpace: null, persistedState: "pending", recoveryState: "needs_attention", storedAudio: true, onDevice: null, cloud: null },
    notes: { state: "idle" },
  };
  const pipeline = notePipeline(input);
  expect(pipeline.steps.find((step) => step.key === "transcript")).toMatchObject({ state: "failed", blocker: { cause: "Not transcribed", action: { kind: "retry" } } });
  const jobs = activityForNote({ input, pipeline, provider: "unknown", onAction: () => {}, actionError: null }, "ios");
  expect(jobs.find((job) => job.kind === "transcribe")).toMatchObject({ state: "needs-attention", detail: "Not transcribed", action: { label: "Try again" } });
  expect(JSON.stringify(jobs)).not.toContain("rec-1");
});
