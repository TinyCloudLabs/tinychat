import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LOCAL_DESKTOP_MODELS } from "@/lib/localTranscriber";
import type { WhisperModelInfo } from "@/lib/voiceNotes/desktopCaptureExtras";
import { CaptureSettings, SettingsPanel, type SettingsPanelProps } from "./CaptureSettings";

const models = (downloaded: string[], selected: string | null): WhisperModelInfo[] =>
  LOCAL_DESKTOP_MODELS.map((m) => ({
    id: m.id,
    label: m.label,
    sizeBytes: m.sizeBytes,
    downloaded: downloaded.includes(m.id),
    selected: m.id === selected,
    downloading: false,
    progress: null,
  }));

const IDLE = { pending: false, error: null };

const APP: SettingsPanelProps = {
  variant: "app",
  extrasAvailable: true,
  load: {
    status: "ready",
    data: {
      models: models(["cohere-transcribe-2.0"], "cohere-transcribe-2.0"),
      selected: "cohere-transcribe-2.0",
      systemAudio: true,
      uploadAudio: false,
    },
  },
  downloads: {},
  microphone: { name: "MacBook Pro Microphone", inputs: [
    { id: "MacBook Pro Microphone", name: "MacBook Pro Microphone" },
    { id: "BlackHole 2ch", name: "BlackHole 2ch" },
  ], currentId: "MacBook Pro Microphone", selectedMissing: null, select: () => {}, unavailable: false, error: null, retry: null },
  modelError: null,
  switches: { systemAudio: IDLE, uploadAudio: IDLE },
  onRetryLoad: () => {},
  onSelectModel: () => {},
  onGetModel: () => {},
  onToggle: () => {},
};

const html = (props: Partial<SettingsPanelProps>) =>
  renderToStaticMarkup(<SettingsPanel {...APP} {...props} />);

describe("SettingsPanel, app", () => {
  test("lists the models with sizes, Get on those not on disk, and the selected one checked", () => {
    const out = html({});
    expect(out).toContain("Cohere Transcribe 2.0 Nano");
    expect(out).toContain("446 MB");
    expect(out).toContain("2.1 GB");
    expect(out).toContain("117 MB");
    expect((out.match(/class="cs-get"/g) ?? []).length).toBe(3);
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*><span[^>]*><\/span><span class="cs-model-text"><span class="cs-name">Cohere Transcribe 2\.0/);
    expect(out).toContain('role="radiogroup"');
  });

  test("only the selected model is a tab stop", () => {
    const modelSection = html({}).split('<section aria-labelledby="cs-mic-h"')[0]!;
    expect((modelSection.match(/role="radio"[^>]*tabindex="0"/g) ?? []).length).toBe(1);
  });

  test("only models on disk are radios; the rest sit outside the radiogroup in a labelled group, each with Get", () => {
    const out = html({
      load: {
        status: "ready",
        data: {
          models: models(["apple-speech", "cohere-transcribe-2.0-nano"], "cohere-transcribe-2.0-nano"),
          selected: "cohere-transcribe-2.0-nano",
          systemAudio: false,
          uploadAudio: false,
        },
      },
    });
    const group = out.slice(out.indexOf('role="radiogroup"'), out.indexOf('role="group"'));
    expect((group.match(/role="radio"/g) ?? []).length).toBe(2);
    expect(group).not.toContain("cs-get");
    expect(group).not.toContain("Parakeet TDT 110M");
    const rest = out.slice(out.indexOf('role="group"'), out.indexOf('<section aria-labelledby="cs-mic-h"'));
    expect(rest).toContain('aria-label="Available to download"');
    expect(rest).not.toContain('role="radio"');
    expect((rest.match(/class="cs-get"/g) ?? []).length).toBe(2);
    expect(rest).toContain("Cohere Transcribe 2.0");
    expect(rest).toContain("2.1 GB");
    expect(out).not.toContain("aria-disabled");
  });

  test("with a model on disk but none selected, the first radio is the tab stop", () => {
    const out = html({
      load: {
        status: "ready",
        data: {
          models: models(["cohere-transcribe-2.0-nano", "parakeet-tdt-110m-en"], null),
          selected: null,
          systemAudio: false,
          uploadAudio: false,
        },
      },
    });
    expect((out.split('<section aria-labelledby="cs-mic-h"')[0]!.match(/role="radio"[^>]*tabindex="0"/g) ?? []).length).toBe(1);
    expect(out).toMatch(/role="radio" aria-checked="false" tabindex="0"[^>]*>.*?Cohere Transcribe 2\.0 Nano/);
  });

  test("with nothing on disk there is no radio, no tab stop, and one line saying so; every model has Get", () => {
    const out = html({
      load: {
        status: "ready",
        data: { models: models([], null), selected: null, systemAudio: false, uploadAudio: false },
      },
    });
    expect(out).toContain("No model on this computer yet. Get one below.");
    const modelSection = out.slice(0, out.indexOf('<section aria-labelledby="cs-mic-h"'));
    expect(modelSection).not.toContain('role="radio"');
    expect(modelSection).not.toContain('role="radiogroup"');
    expect((out.match(/class="cs-get"/g) ?? []).length).toBe(4);
  });

  test("a downloading row is a focusable progressbar with a label and spoken value text", () => {
    const out = html({ downloads: { "cohere-transcribe-2.0-nano": { status: "downloading", fraction: 0.4 } } });
    expect(out).toMatch(
      /role="progressbar" tabindex="0" aria-label="Cohere Transcribe 2\.0 Nano download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40" aria-valuetext="Downloading, 40%"/,
    );
  });

  test("the microphone, the two switches with their copy, and no shortcuts", () => {
    const out = html({});
    expect(out).toContain("MacBook Pro Microphone");
    expect(out).toContain("BlackHole 2ch");
    expect(out).toContain('aria-checked="true"');
    expect(out).toContain("Also record this Mac&#x27;s audio");
    expect(out).toContain("Upload audio to TinyCloud");
    expect(out).toContain("Audio stays on this Mac. Transcripts and notes still sync to your TinyCloud space. Private transcription still sends audio to be transcribed, then deletes it.");
    expect(out).toMatch(/role="switch" aria-checked="true"[^>]*data-testid="switch-system-audio"/);
    expect(out).toMatch(/role="switch" aria-checked="false"[^>]*data-testid="switch-upload-audio"/);
    expect(out.toLowerCase()).not.toContain("shortcut");
  });

  test("a saved missing input names the fallback microphone", () => {
    const out = html({ microphone: { ...APP.microphone, selectedMissing: "Bose" } });
    expect(out).toContain("Bose isn&#x27;t connected · using MacBook Pro Microphone");
    expect(out).toContain("BlackHole 2ch");
  });

  test("a download shows its percentage as a progressbar in place of Get", () => {
    const out = html({ downloads: { "cohere-transcribe-2.0-nano": { status: "downloading", fraction: 0.4 } } });
    expect(out).toContain('role="progressbar"');
    expect(out).toContain('aria-valuenow="40"');
    expect(out).toContain("40%");
    expect(out).not.toContain('data-testid="get-cohere-transcribe-2.0-nano"');
  });

  test("a failed download says so on its row and offers Retry", () => {
    const out = html({ downloads: { "cohere-transcribe-2.0-nano": { status: "error", message: "Network lost" } } });
    expect(out).toContain("Could not download Cohere Transcribe 2.0 Nano: Network lost");
    expect(out).toContain('aria-label="Retry Cohere Transcribe 2.0 Nano"');
  });

  test("a failed switch shows its error and keeps its value", () => {
    const out = html({
      switches: { systemAudio: { pending: false, error: "Could not change this setting: no permission" }, uploadAudio: IDLE },
    });
    expect(out).toContain("Could not change this setting: no permission");
    expect(out).toMatch(/role="switch" aria-checked="true"[^>]*data-testid="switch-system-audio"/);
  });

  test("with nothing registered, it says the settings are not in this build", () => {
    const out = html({ extrasAvailable: false });
    expect(out).toContain("Capture settings aren’t available in this build.");
    expect(out).not.toContain('role="switch"');
  });

  test("a failed load shows the error with Try again; loading shows a status", () => {
    expect(html({ load: { status: "error", message: "Could not load the capture settings: boom" } })).toContain("Try again");
    expect(html({ load: { status: "loading" } })).toContain("Loading…");
  });

  test("no microphone and no microphone list are different messages", () => {
    expect(html({ microphone: { ...APP.microphone, name: null, inputs: [], unavailable: false } })).toContain("No microphone found.");
    expect(html({ microphone: { ...APP.microphone, name: null, inputs: [], unavailable: true } })).toContain("Microphone choice isn’t available here.");
  });
});

test("system audio setting explains the capture scope and timing", () => {
  const out = html({});
  expect(out).toContain("Also record this Mac&#x27;s audio");
  expect(out).toContain("Records everything this Mac plays as Them, with your mic as Me.");
  expect(out).toContain("Turning it off applies when you resume. Turning it on applies to your next recording.");
});

describe("SettingsPanel, names in the call", () => {
  const row = (enabled: boolean, permission: "granted" | "missing") =>
    ({ enabled, permission, pending: false, error: null, onToggle: () => {}, onOpenSettings: () => {} });
  const callNamesSwitch = (out: string) => out.match(/<button[^>]*data-testid="switch-call-names"[^>]*>/)?.[0] ?? null;

  test("not shown unless the app offers it", () => {
    expect(html({})).not.toContain("Read names from the call window");
    expect(html({ callNames: null })).not.toContain("switch-call-names");
  });

  test("one switch in Meetings, with its label and no description line", () => {
    const out = html({ callNames: row(false, "missing") });
    const meetings = out.slice(out.indexOf('aria-labelledby="cs-meet-h"'));
    expect(meetings).toContain("Read names from the call window");
    expect(callNamesSwitch(out)).toContain('aria-checked="false"');
    expect(callNamesSwitch(out)).not.toContain("aria-describedby");
    // The row's text is the label alone.
    const rest = out.slice(out.indexOf("Read names from the call window"));
    expect(rest.slice(0, rest.indexOf("</div></div>"))).toBe("Read names from the call window</b>");
    expect(out).not.toContain("Open System Settings");
  });

  test("on while macOS has not allowed it: one Open System Settings button; allowed: none", () => {
    const missing = html({ callNames: row(true, "missing") });
    expect(callNamesSwitch(missing)).toContain('aria-checked="true"');
    expect(missing.match(/Open System Settings/g)).toHaveLength(1);
    expect(missing).toContain('data-testid="call-names-open-settings"');
    expect(html({ callNames: row(true, "granted") })).not.toContain("Open System Settings");
  });

  test("a failed change shows its error", () => {
    const out = html({ callNames: { ...row(false, "missing"), error: "Could not change this setting: denied" } });
    expect(out).toContain("Could not change this setting: denied");
  });
});

describe("SettingsPanel, web", () => {
  const out = html({ variant: "microphone-only", extrasAvailable: false });
  test("microphone, automatic stop off by default, and the line about what needs the app", () => {
    expect(out).toContain("Local transcription and meeting audio need the TinyCloud One app.");
    expect(out).toContain("MacBook Pro Microphone");
    expect(out).toContain("Automatic stop");
    expect(out).toMatch(/role="switch" aria-checked="false"[^>]*data-testid="switch-auto-stop"/);
    expect(out).not.toContain("Whisper");
    expect(out).not.toContain('data-testid="switch-system-audio"');
    expect(out).not.toContain('data-testid="switch-upload-audio"');
  });
});

describe("CaptureSettings", () => {
  test("the button is labelled, collapsed, and opens a dialog labelled Capture settings", () => {
    const closed = renderToStaticMarkup(<CaptureSettings variant="microphone-only" inputs={null} />);
    expect(closed).toContain('aria-label="Capture settings"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('role="dialog"');

    const open = renderToStaticMarkup(<CaptureSettings variant="microphone-only" inputs={null} defaultOpen />);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toMatch(/role="dialog" aria-labelledby="([^"]+)"/);
    expect(open).toContain(">Capture settings</h2>");
  });

  test("the open popover has a polite live region for announcements", () => {
    const open = renderToStaticMarkup(<CaptureSettings variant="microphone-only" inputs={null} defaultOpen />);
    expect(open).toMatch(/role="status" aria-live="polite"/);
  });

  test("the app variant with no registered extras shows the unavailable state", () => {
    const open = renderToStaticMarkup(<CaptureSettings variant="app" inputs={null} extras={null} defaultOpen />);
    expect(open).toContain("Capture settings aren’t available in this build.");
  });
});

test("names in the call: the row sits inside the Mac audio row, right under its text", () => {
  const out = html({ callNames: { enabled: true, permission: "granted", pending: false, error: null, onToggle: () => {}, onOpenSettings: () => {} } });
  // The Mac audio switch, its label and description, then the names row before the Mac audio row closes.
  expect(out).toMatch(/data-testid="switch-system-audio"[^]*?macOS asks for permission once\.<\/span><div class="cs-tgl"><button[^>]*data-testid="switch-call-names"/);
  // The upload switch is a row of its own, after both.
  expect(out.indexOf('data-testid="switch-call-names"')).toBeLessThan(out.indexOf('data-testid="switch-upload-audio"'));
  expect(out).toMatch(/Read names from the call window<\/b><\/div><\/div><\/div><\/div><div class="cs-tgl"><button[^>]*data-testid="switch-upload-audio"/);
});
