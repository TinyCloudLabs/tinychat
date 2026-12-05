import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { PlatformContext } from "@/lib/platform";
import { TranscribeActionFor } from "./TranscribeAction";

let root: Root | null = null;
let cleanup: (() => void) | null = null;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = null; cleanup?.(); cleanup = null; });

test("a saved-audio recovery action uses the durable-job retry, not a new private create", async () => {
  cleanup = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const calls: string[] = [];
  await act(async () => root!.render(<MemoryRouter><PlatformContext.Provider value="ios"><TranscribeActionFor
    noteId="rec-1" durationSecs={1800} read={{ state: "read", phone: null }} recovery label="Try again"
    transcription={{ availability: "available", consented: true, maxSeconds: 10800, maxBytes: 186496800, jobs: new Map(),
      onTranscribe: () => { calls.push("ordinary"); }, onTranscribePrivately: () => { calls.push("new private"); },
      onRetryStoredNote: async () => { calls.push("durable retry"); return null; }, onConsent: () => {}, onTurnOff: () => {}, onRecheck: () => {} }}
  /></PlatformContext.Provider></MemoryRouter>));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="transcribe-button"]')!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
  expect(calls).toEqual(["durable retry"]);
});

test("the stored-audio Retry remains visible while private availability is unknown", async () => {
  cleanup = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><PlatformContext.Provider value="ios"><TranscribeActionFor
    noteId="rec-1" durationSecs={1800} read={{ state: "read", phone: null }} recovery label="Try again"
    transcription={{ availability: "failed", consented: true, maxSeconds: null, jobs: new Map(),
      onTranscribe: () => {}, onTranscribePrivately: () => null, onConsent: () => {}, onTurnOff: () => {}, onRecheck: () => {} }}
  /></PlatformContext.Provider></MemoryRouter>));
  expect(host.querySelector<HTMLButtonElement>('[data-testid="transcribe-button"]')?.textContent).toContain("Try again");
});
