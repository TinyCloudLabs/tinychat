// The route control: what it offers in each private cloud state, and that the
// longer explanation is one link away (How it works), never a paragraph here.
// On this browser is offered unconditionally (TC-836): it needs no account or network check.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { aboutHref } from "@/lib/about";
import { __setVoiceNotesForTests, type CaptureStatus, type VoiceNotesPlugin } from "@/lib/voiceNotes/nativeVoiceNotes";
import { __setOnDeviceSttForTests } from "@/lib/voiceNotes/onDeviceStt";
import { createFakeOnDeviceStt } from "@/lib/voiceNotes/fakeOnDeviceStt";
import { __resetOnDeviceSttStoreForTests, onDeviceSttStore } from "@/lib/voiceNotes/onDeviceSttStore";
import { resetWebCaptureState } from "@/test/webCaptureState";
import { requestRecordingRoute, routeUnavailable, SIGNED_OUT_ROUTE, TranscriptionRouteControl, useLiveRouteOverride } from "./TranscriptionRouteControl";
import type { SetTranscriberResult } from "./voiceNoteRecorderController";
import type { VoiceNoteTranscriptionProps } from "./transcriptionProps";

const noop = () => {};

function transcription(patch: Partial<VoiceNoteTranscriptionProps> = {}): VoiceNoteTranscriptionProps {
  return { availability: "available", consented: true, maxSeconds: 600, maxBytes: 186_496_800, jobs: new Map(), onTranscribe: noop, onConsent: noop, onTurnOff: noop, onRecheck: noop, ...patch };
}

function render(value: VoiceNoteTranscriptionProps | undefined, defaultAsking?: boolean, signedIn = true): string {
  __setOnDeviceSttForTests(createFakeOnDeviceStt().plugin);
  return renderToStaticMarkup(
    <MemoryRouter>
      <TranscriptionRouteControl transcription={value} signedIn={signedIn} defaultAsking={defaultAsking} />
    </MemoryRouter>,
  );
}

afterEach(() => {
  __setOnDeviceSttForTests(createFakeOnDeviceStt().plugin);
});
afterAll(resetWebCaptureState);

const segments = (html: string) => (html.match(/role="radio"/g) ?? []).length;

describe("TranscriptionRouteControl", () => {
  test("hidden (no private cloud for this build or account): Off and On this browser only, On this browser by default (native's own default)", () => {
    for (const value of [undefined, transcription({ availability: "failed", consented: false })]) {
      const html = render(value);
      expect(html).toContain(">Transcription</h3>");
      expect(segments(html)).toBe(2);
      expect(html).not.toContain(">Private</span>");
      expect(html).toContain("Transcribed on this browser");
      expect(html).toContain('data-route="on-device"');
    }
  });

  test("checking: Off and On this browser shown, nothing from private cloud to choose yet", () => {
    expect(segments(render(transcription({ availability: "checking", consented: false })))).toBe(2);
    expect(render(transcription({ availability: "checking", consented: true }))).toContain("Checking Private…");
  });

  test("failed for someone who chose private cloud: told, with Check again; nobody else hears of it", () => {
    const html = render(transcription({ availability: "failed", consented: true }));
    expect(html).toContain("Private isn&#x27;t available right now.");
    expect(html).toContain('data-testid="voice-note-transcription-recheck"');
    expect(render(transcription({ availability: "failed", consented: false }))).not.toContain("unavailable");
  });

  test("a native status failure is visible before Private consent", () => {
    const html = render(transcription({ availability: "failed", consented: false, checkErrorCode: "native_status_failed" }));
    expect(html).toContain("Couldn&#x27;t check this browser&#x27;s file upload.");
    expect(html).toContain('data-testid="voice-note-transcription-recheck"');
  });

  test("available and on: Off · On this browser · Private cloud with Private cloud chosen, and its route", () => {
    const html = render(transcription());
    expect(segments(html)).toBe(3);
    expect(html).toMatch(/aria-checked="true"[^>]*>.*?Private/);
    expect(html).toContain('data-route="private-cloud"');
    expect(html).toContain(">Private</span>");
    expect(html).toContain("Private transcribes your notes.");
    expect(html).not.toContain("voice-note-transcription-consent");
  });

  test("available without consent: choosing Private shows the disclosure and both choices", () => {
    const off = render(transcription({ consented: false }));
    expect(off).toContain('data-route="on-device"');
    expect(off).not.toContain("voice-note-transcription-enable");
    const asking = render(transcription({ consented: false }), true);
    expect(asking).toContain('data-testid="voice-note-transcription-consent"');
    expect(asking).toContain("Private transcription sends this note&#x27;s audio from this browser to TinyCloud Private Transcription, a sealed hardware enclave. It&#x27;s deleted there once the transcript is ready. TinyCloud One never sees it.");
    expect(asking).not.toContain("minutes");
    expect(asking).toContain(">Use Private transcription</button>");
    expect(asking).toContain(">Not now</button>");
    expect(asking).not.toContain("Tinfoil");
  });

  test("On this browser shows the model state and a Download action when the model is not ready", () => {
    const fake = createFakeOnDeviceStt();
    __setOnDeviceSttForTests(fake.plugin);
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TranscriptionRouteControl transcription={transcription({ consented: false })} signedIn />
      </MemoryRouter>,
    );
    expect(html).toContain(">Local</span>");
    expect(segments(html)).toBe(3);
  });

  test("an iPhone with a choice of local model names the one that transcribes, and what a missing one needs", async () => {
    const fake = createFakeOnDeviceStt();
    fake.controls.useIosModels({ ramBytes: 8_000_000_000, ready: ["parakeet-tdt-0.6b-v3-coreml"], selected: "parakeet-tdt-0.6b-v3-coreml" });
    __setOnDeviceSttForTests(fake.plugin);
    __resetOnDeviceSttStoreForTests();
    await onDeviceSttStore.refresh();
    const line = () => renderToStaticMarkup(<MemoryRouter><TranscriptionRouteControl transcription={undefined} signedIn /></MemoryRouter>);
    expect(line()).toContain("Transcribed on this browser with Parakeet TDT 0.6B v3.");
    await fake.plugin.selectModel({ id: "cohere-transcribe-2.0-nano" });
    await onDeviceSttStore.refresh();
    const missing = line();
    expect(missing).toContain("with Cohere Transcribe 2.0 Nano once it&#x27;s downloaded. Not downloaded (567 MB)");
    expect(missing).toContain(">Download</button>");
    __resetOnDeviceSttStoreForTests();
  });

  test("the explanation is a link to How it works → Where your audio goes", () => {
    for (const html of [render(undefined), render(transcription()), render(transcription({ consented: false }), true)]) {
      expect(html).toContain(`href="${aboutHref("transcription")}"`);
    }
  });

  test("signed out: only On this browser is offered, selected and enforced — never Off, even with private cloud otherwise available", () => {
    for (const value of [undefined, transcription({ consented: true }), transcription({ consented: false })]) {
      const html = render(value, false, false);
      expect(segments(html)).toBe(1);
      expect(html).toContain('data-route="on-device"');
      expect(html).toContain(">Local</span>");
      expect(html).not.toContain(">Audio only</span>");
      expect(html).not.toContain(">Private</span>");
    }
  });
});

// useLiveRouteOverride, mounted (TC-836 round-2 finding 2): while a recording is already live
// (the "minimized and reopened" remount case the review called out), native's own
// `status().options.transcriber` must win over the stored default — which this very recording
// may have been overridden away from. There is no DOM in this workspace, so the hook (no host
// elements) is mounted directly, as SavedReceipt.test.tsx does for useOnDeviceReceipt.
describe("a live recorder's selection is always the provider's", () => {
  const checked = (html: string) =>
    [...html.matchAll(/<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ""));
  const renderWith = (id: "off" | "on-device" | "private-cloud", value: VoiceNoteTranscriptionProps, asking: boolean) => {
    __setOnDeviceSttForTests(createFakeOnDeviceStt().plugin);
    return renderToStaticMarkup(
      <MemoryRouter>
        <TranscriptionRouteControl
          transcription={value}
          signedIn
          defaultAsking={asking}
          recorder={{ transcriber: { id, identifySpeakers: false, source: "recording" }, setTranscriber: async () => "ok" }}
        />
      </MemoryRouter>,
    );
  };

  test("while the consent question is open, the selected route is still the provider's", () => {
    for (const id of ["off", "on-device"] as const) {
      const html = renderWith(id, transcription({ consented: false }), true);
      expect(html).toContain('data-testid="voice-note-transcription-consent"');
      expect(html).toContain(`data-route="${id}"`);
      expect(checked(html)).toEqual([id === "off" ? "Audio only" : "Local"]);
    }
  });

  test("with consent given the selection is the provider's too", () => {
    expect(checked(renderWith("private-cloud", transcription(), false))).toEqual(["Private"]);
    expect(checked(renderWith("on-device", transcription(), false))).toEqual(["Local"]);
  });
});

describe("requestRecordingRoute: the provider's answer is shown, logged, and never overridden", () => {
  async function run(request: () => Promise<SetTranscriberResult>, next: "off" | "on-device" | "private-cloud" = "private-cloud") {
    const events: string[] = [];
    const logged = spyOn(console, "error").mockImplementation(() => {});
    await requestRecordingRoute(next, request, {
      needsConsent: () => events.push("consent"),
      settled: () => events.push("settled"),
      notify: (message) => events.push(`notify:${message}`),
    });
    const errors = logged.mock.calls.length;
    logged.mockRestore();
    return { events, errors };
  }

  test("ok settles quietly", async () => {
    expect(await run(async () => "ok")).toEqual({ events: ["settled"], errors: 0 });
  });

  test("needs_consent asks for consent and says nothing", async () => {
    expect(await run(async () => "needs_consent")).toEqual({ events: ["consent"], errors: 0 });
  });

  test("unavailable names the mode that was picked, and is logged", async () => {
    expect(await run(async () => "unavailable")).toEqual({ events: [`notify:${routeUnavailable("private-cloud")}`], errors: 1 });
    expect(routeUnavailable("private-cloud")).toBe("Private isn't available right now");
    expect(routeUnavailable("on-device")).toBe("Local isn't available right now");
  });

  test("locked_signed_out says to sign in, and is logged", async () => {
    expect(await run(async () => "locked_signed_out", "off")).toEqual({ events: [`notify:${SIGNED_OUT_ROUTE}`], errors: 1 });
  });

  test("a rejected change says why, and is logged", async () => {
    const { events, errors } = await run(async () => { throw new Error("plugin down"); });
    expect(events).toEqual(["notify:Could not change the transcription to Private: plugin down"]);
    expect(errors).toBe(1);
  });
});

describe("useLiveRouteOverride, mounted", () => {
  const domSaved = { window: (globalThis as { window?: unknown }).window, act: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT };
  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { setTimeout, clearTimeout, event: undefined, HTMLIFrameElement: class {} };
  });
  afterAll(() => {
    (globalThis as { window?: unknown }).window = domSaved.window;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = domSaved.act;
  });

  /** `getCaptureDefaults` backs the stored-default fallback (`readDefaultTranscriber`); every
   * test supplies it so that path resolves deterministically instead of silently rejecting. */
  function fakeStatus(status: Partial<CaptureStatus>, defaultTranscriber: "off" | "on-device" = "on-device") {
    const plugin = {
      status: async () => status,
      getCaptureDefaults: async () => ({ accountDid: null, transitionGen: 0, transcriber: defaultTranscriber, identifySpeakers: false, status: "signed_in" as const }),
    } as unknown as VoiceNotesPlugin;
    __setVoiceNotesForTests(plugin, { available: true });
  }

  function Probe(props: { signedIn: boolean; seen: ReturnType<typeof useLiveRouteOverride>[] }) {
    props.seen.push(useLiveRouteOverride(props.signedIn));
    return null;
  }
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: null, textContent: "", addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement;
  let root: Root | null = null;
  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
  });
  async function render(signedIn: boolean, seen: ReturnType<typeof useLiveRouteOverride>[]) {
    root = createRoot(container);
    await act(async () => root!.render(<Probe signedIn={signedIn} seen={seen} />));
    await act(async () => {});
  }

  test("a live recording already set to Off overrides the stored default on remount", async () => {
    fakeStatus({ intent: "recording", options: { transcriber: "off", identifySpeakers: false } });
    const seen: ReturnType<typeof useLiveRouteOverride>[] = [];
    await render(true, seen);
    expect(seen.at(-1)!.activeOverride).toBe("off");
    expect(seen.at(-1)!.onDeviceDefault).toBeNull();
  });

  test("a live recording set to Private cloud overrides the stored default on remount", async () => {
    fakeStatus({ intent: "paused", options: { transcriber: "private-cloud", identifySpeakers: false } });
    const seen: ReturnType<typeof useLiveRouteOverride>[] = [];
    await render(true, seen);
    expect(seen.at(-1)!.activeOverride).toBe("private-cloud");
  });

  test("no live recording falls back to the stored default, with no override", async () => {
    fakeStatus({ intent: "stopped" });
    const seen: ReturnType<typeof useLiveRouteOverride>[] = [];
    await render(true, seen);
    expect(seen.at(-1)!.activeOverride).toBeNull();
    expect(seen.at(-1)!.onDeviceDefault).toBe(true);
  });

  test("signed out never reads native status: no override, no default", async () => {
    fakeStatus({ intent: "recording", options: { transcriber: "off", identifySpeakers: false } });
    const seen: ReturnType<typeof useLiveRouteOverride>[] = [];
    await render(false, seen);
    expect(seen.at(-1)!.activeOverride).toBeNull();
    expect(seen.at(-1)!.onDeviceDefault).toBeNull();
  });
});
