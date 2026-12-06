// The minimised recorder (TC-870): the Ribbon, the sidebar dock and the Capture item's dot, in each state.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { renderToStaticMarkup } from "react-dom/server";

import { PlatformContext, type AppPlatform } from "@/lib/platform";

import { HeaderLiveChipView } from "../HeaderLiveChip";
import {
  StaticRecorderProvider,
  useRecorder,
  type RecorderValue,
} from "../RecorderProvider";
import { CaptureDot } from "./CaptureDot";
import { MinimizedAlert, MinimizedLimitNotice } from "./MinimizedAlert";
import { MinimizedProvider } from "./MinimizedProvider";
import { RibbonView } from "./Ribbon";
import { SidebarDockView } from "./SidebarDock";

const minutes = (m: number, s = 0) => (m * 60 + s) * 1000;

/** A whole RecorderValue, as the provider builds it, with `patch` on top. */
function recorderWith(patch: Partial<RecorderValue>): RecorderValue {
  let seen: RecorderValue | null = null;
  const Grab = () => {
    seen = useRecorder();
    return null;
  };
  renderToStaticMarkup(
    <StaticRecorderProvider value={patch}>
      <Grab />
    </StaticRecorderProvider>,
  );
  return seen!;
}

const LIVE: Partial<RecorderValue> = {
  phase: "recording",
  mic: { state: "recording", reason: null },
  startedAt: 0,
  audioMs: minutes(0, 6),
  elapsedMs: minutes(0, 6),
  autoStop: true,
};
const PAUSED: Partial<RecorderValue> = {
  ...LIVE,
  mic: { state: "paused", reason: "user" },
  elapsedMs: minutes(0, 15),
};
const INTERRUPTED: Partial<RecorderValue> = {
  ...LIVE,
  mic: { state: "interrupted", reason: "call" },
};

const ribbon = (
  patch: Partial<RecorderValue>,
  elapsedMs = patch.elapsedMs ?? 0,
  extra: {
    announcement?: string;
    entering?: boolean;
    silencedSinceMs?: number | null;
  } = {},
) =>
  renderToStaticMarkup(
    <RibbonView
      recorder={recorderWith(patch)}
      elapsedMs={elapsedMs}
      theme="night"
      {...extra}
    />,
  );
const dock = (
  patch: Partial<RecorderValue>,
  elapsedMs = patch.elapsedMs ?? 0,
  silencedSinceMs: number | null = null,
) =>
  renderToStaticMarkup(
    <SidebarDockView
      recorder={recorderWith(patch)}
      elapsedMs={elapsedMs}
      silencedSinceMs={silencedSinceMs}
      theme="night"
    />,
  );
const SILENCED: Partial<RecorderValue> = {
  ...LIVE,
  mic: { state: "silenced", reason: "os_silenced" },
};
const bars = (html: string) => (html.match(/data-bar="/g) ?? []).length;
/** The text the first aria-describedby (the open control's) points at, in order. */
function describedBy(html: string): string {
  const ids = /aria-describedby="([^"]+)"/.exec(html)![1]!.split(" ");
  return ids.map((id) => /^[^<]*/.exec(html.slice(html.indexOf(">", html.indexOf(`id="${id}"`)) + 1))![0]).join(" ");
}

describe("RibbonView", () => {
  test("recording: one labelled control for the timer and bars, Pause, and a Stop that saves", () => {
    const html = ribbon(LIVE);
    expect(html).toContain('data-state="live"');
    expect(html).toContain(">0:06</span>");
    expect(html).toContain('aria-label="Recording. Open recorder"');
    expect(describedBy(html)).toMatch(/^0:06 Stops at .+/);
    expect(html).toContain('aria-label="Pause recording"');
    expect(html).toContain('aria-label="Stop and save"');
    expect(html).toContain('data-testid="ribbon-open"');
  });

  test("the timer and bars share one button, and no control is nested in it", () => {
    const html = ribbon(LIVE);
    const open = html.slice(
      html.indexOf('data-testid="ribbon-open"'),
      html.indexOf("</button>", html.indexOf('data-testid="ribbon-open"')),
    );
    expect(open).toContain("ribbon-timer");
    expect(open).toContain("ribbon-bars");
    expect(open).not.toContain("<button");
  });

  test("no discard and no notes", () => {
    const html = ribbon(LIVE);
    expect(html).not.toMatch(/discard|notes/i);
    expect(html.match(/<button/g)).toHaveLength(3);
  });

  test("paused: Resume in place of Pause, the timer dims, the bars hold", () => {
    const html = ribbon(PAUSED);
    expect(html).toContain('data-state="paused"');
    expect(html).toContain('data-live="false"');
    expect(html).toContain('aria-label="Resume recording"');
    expect(html).not.toContain('aria-label="Pause recording"');
    expect(html).toContain('aria-label="Paused. Open recorder"');
    expect(describedBy(html)).toMatch(/^0:15 Stops at .+/);
    expect(html).toContain(">0:15</span>");
  });

  test("30 bars, hidden from assistive technology", () => {
    expect(bars(ribbon(LIVE))).toBe(30);
    expect(ribbon(LIVE)).toContain('data-spectrum-bars="" data-paused="false"');
    expect(ribbon(PAUSED)).toContain('data-paused="true"');
  });

  test("interrupted: not live, so no red recording state", () => {
    const html = ribbon(INTERRUPTED);
    expect(html).toContain('data-live="false"');
    expect(html).not.toContain('data-state="live"');
  });

  test("a mic that cannot be paused or resumed leaves the toggle disabled", () => {
    const html = ribbon({ ...INTERRUPTED, controlPending: "pause" });
    expect(html).toContain('disabled=""');
  });

  test("the polite live region carries the announcement and is empty otherwise", () => {
    expect(ribbon(LIVE, 6000, { announcement: "Minimized" })).toContain(
      'role="status" class="sr-only" data-testid="minimized-announcement">Minimized<',
    );
    expect(ribbon(LIVE)).toContain(
      'data-testid="minimized-announcement"></span>',
    );
  });

  test("entering is the only state that carries the entrance class", () => {
    expect(ribbon(LIVE, 6000, { entering: true })).toContain("is-entering");
    expect(ribbon(LIVE)).not.toContain("is-entering");
  });
});

// TC-2077 made the minimised bar small for the desktop. The phone (iOS, Android, the web) keeps its Ribbon:
// moving bars and the stop time under them; only the Mac app's Ribbon and the sidebar dock are the small bar.
describe("the minimised bar's platform split", () => {
  const ribbonOn = (platform: AppPlatform, patch: Partial<RecorderValue>) =>
    renderToStaticMarkup(
      <PlatformContext.Provider value={platform}>
        <RibbonView recorder={recorderWith(patch)} elapsedMs={patch.elapsedMs ?? 0} theme="night" />
      </PlatformContext.Provider>,
    );

  for (const platform of ["ios", "android", "web"] as const) {
    test(`${platform}: the full Ribbon, with 30 moving bars and no small-bar readout or limit line`, () => {
      const html = ribbonOn(platform, LIVE);
      expect(html).toContain('data-size="full"');
      expect(bars(html)).toBe(30);
      expect(html).toContain('data-spectrum-bars="" data-paused="false"');
      expect(html).toContain('data-testid="ribbon-stops"');
      expect(html).not.toContain("ribbon-remaining");
      expect(html).not.toContain("ribbon-limit");
      expect(html).not.toContain("mini-tip");
    });
  }

  test("tauri: the small bar, with no waveform", () => {
    const html = ribbonOn("tauri", LIVE);
    expect(html).toContain('data-size="small"');
    expect(bars(html)).toBe(0);
    expect(html).not.toContain("data-spectrum-bars");
    expect(html).toContain('data-testid="ribbon-remaining"');
    expect(html).toContain('data-testid="ribbon-limit"');
  });

  test("ribbon.css: the phone sizes are the Ribbon's own; the small sizes apply only under data-size=small", () => {
    const css = postcss.parse(readFileSync(new URL("./ribbon.css", import.meta.url), "utf8"));
    const decls = (selector: string) => {
      const found: Record<string, string> = {};
      css.walkRules((rule) => {
        if (rule.parent?.type !== "root" || !rule.selectors.includes(selector)) return;
        rule.walkDecls((decl) => {
          found[decl.prop] = decl.value;
        });
      });
      return found;
    };
    expect(decls(".ribbon")).toMatchObject({ gap: "10px", padding: "6px 6px 6px 16px", "border-radius": "22px" });
    expect(decls(".ribbon-timer")).toMatchObject({ "font-size": "19px" });
    expect(decls(".ribbon .mini-disc")).toMatchObject({ width: "40px", height: "40px" });
    expect(decls(".ribbon .mini-stop-glyph")).toMatchObject({ width: "13px", height: "13px" });
    expect(decls(".ribbon-bars")).toMatchObject({ flex: "1" });
    expect(decls('.ribbon-skin[data-size="small"] .ribbon')).toMatchObject({ padding: "3px 4px 5px 14px" });
    expect(decls('.ribbon-skin[data-size="small"] .ribbon-timer')).toMatchObject({ "font-size": "17px" });
    expect(decls('.ribbon-skin[data-size="small"] .ribbon .mini-disc')).toMatchObject({ width: "30px" });
  });
});

describe("a silenced mic", () => {
  const SINCE = Date.now() - 60_000;

  test("the Ribbon stays red but its bars are flat: nothing follows the level", () => {
    const html = ribbon(SILENCED);
    expect(html).toContain('data-state="live"');
    expect(html).toContain('data-spectrum-bars="" data-paused="false"');
    expect(html).toContain("#ff6b62");
    expect(html).not.toContain("#8f8993");
    // Resting height, the same for every bar.
    expect(html.match(/scaleY\(0\.120\)/g)).toHaveLength(30);
  });

  test("the dock has no waveform to rest at a floor", () => {
    expect(dock(SILENCED)).not.toContain("data-spectrum-bars");
  });

  test("after five seconds of silence the no-sound line is in the accessible name, and the dock has no status line", () => {
    expect(ribbon(SILENCED, 6000, { silencedSinceMs: SINCE })).toContain(
      'aria-label="Recording. No sound from the microphone. Open recorder"',
    );
    const html = dock(SILENCED, 6000, SINCE);
    expect(html).toContain(
      'aria-label="Recording. No sound from the microphone. Open recorder"',
    );
    expect(html).not.toContain("dock-status");
  });

  test("before that, it is only Recording", () => {
    expect(ribbon(SILENCED, 6000, { silencedSinceMs: Date.now() })).toContain(
      'aria-label="Recording. Open recorder"',
    );
  });
});

describe("MinimizedAlert", () => {
  const alert = (patch: Partial<RecorderValue>) =>
    withProvider(patch, <MinimizedAlert />);

  test("a failed Pause is a role=alert with a way to open the recorder", () => {
    const html = alert({ ...LIVE, error: "Could not pause: microphone busy" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Could not pause: microphone busy");
    expect(html).toContain('aria-label="Open recorder"');
    expect(html).not.toContain("Try again");
  });

  test("a Stop whose outcome is unknown offers Stop again", () => {
    const html = alert({ ...LIVE, phase: "stopping", error: "Could not stop" });
    expect(html).toContain('data-testid="minimized-alert-retry"');
    expect(html).toContain("Try again");
  });

  test("nothing without an error, or with none of a recording's phases under way", () => {
    expect(alert(LIVE)).toBe("");
    expect(alert({ error: "Could not save" })).toBe("");
  });

  test("nothing outside the final recorder", () => {
    expect(() => renderToStaticMarkup(<MinimizedAlert />)).toThrow();
  });
});

describe("MinimizedLimitNotice (the rail's floating row after an automatic stop)", () => {
  const notice = "Stopped at the 1-hour limit.";
  test("names the limit while the note saves and once it is saved, with a way to open the recorder", () => {
    for (const patch of [{ phase: "saving" as const }, { phase: "idle" as const, outcome: "saved" as const }]) {
      const html = withProvider({ ...patch, limitNotice: notice }, <MinimizedLimitNotice />);
      expect(html).toMatch(/role="status"[^>]*>Stopped at the 1-hour limit\.</);
      expect(html).toContain('aria-label="Open recorder"');
    }
  });

  test("nothing after a manual Stop, or while a recording is live", () => {
    expect(withProvider({ phase: "saving" }, <MinimizedLimitNotice />)).toBe("");
    expect(withProvider({ ...LIVE, limitNotice: notice }, <MinimizedLimitNotice />)).toBe("");
  });
});

describe("SidebarDockView", () => {
  test("no waveform", () => {
    expect(bars(dock(LIVE))).toBe(0);
    expect(dock(LIVE)).not.toContain("data-spectrum-bars");
  });

  test("recording: the time, Pause, Stop and an open control, and no Listening line", () => {
    const html = dock(LIVE);
    expect(html).toContain('data-testid="sidebar-dock"');
    expect(html).toContain(">0:06</span>");
    expect(html).toContain('aria-label="Recording. Open recorder"');
    expect(describedBy(html)).toMatch(/^Recording stops at .+/);
    expect(html).toContain('aria-label="Pause recording"');
    expect(html).toContain('aria-label="Stop and save"');
    expect(html).not.toContain("Listening");
  });

  test("the open control is not a parent of Pause or Stop", () => {
    const html = dock(LIVE);
    const open = html.slice(
      html.indexOf('data-testid="dock-open"'),
      html.indexOf("</button>", html.indexOf('data-testid="dock-open"')),
    );
    expect(open).not.toContain("dock-pause");
    expect(open).not.toContain("dock-stop");
  });

  test("paused: Resume, and no status line", () => {
    const html = dock(PAUSED);
    expect(html).toContain('aria-label="Resume recording"');
    expect(html).toContain('data-state="paused"');
    expect(html).not.toContain("Resting");
  });

  test("interrupted: not live", () => {
    expect(dock(INTERRUPTED)).toContain('data-live="false"');
  });
});

function withProvider(
  patch: Partial<RecorderValue>,
  children: React.ReactNode,
) {
  return renderToStaticMarkup(
    <StaticRecorderProvider value={patch}>
      <MinimizedProvider>{children}</MinimizedProvider>
    </StaticRecorderProvider>,
  );
}

describe("CaptureDot", () => {
  test("red while live", () => {
    const html = withProvider(LIVE, <CaptureDot />);
    expect(html).toContain('data-dot="live"');
    expect(html).toContain(", recording");
  });

  test("grey while paused", () => {
    expect(withProvider(PAUSED, <CaptureDot />)).toContain('data-dot="paused"');
  });

  test("hollow, never red, when the mic is interrupted", () => {
    const html = withProvider(INTERRUPTED, <CaptureDot />);
    expect(html).toContain('data-dot="hollow"');
    expect(html).not.toContain('data-dot="live"');
  });

  test("nothing when idle, after the recording, or outside the final recorder", () => {
    expect(withProvider({}, <CaptureDot />)).toBe("");
    expect(
      withProvider({ phase: "saving", savePercent: 10 }, <CaptureDot />),
    ).toBe("");
    expect(renderToStaticMarkup(<CaptureDot />)).toBe("");
  });
});

describe("HeaderLiveChipView", () => {
  test("the elapsed time and a red dot while live; grey when paused; hollow when interrupted", () => {
    const chip = (patch: Partial<RecorderValue>) =>
      withProvider(
        patch,
        <HeaderLiveChipView recorder={recorderWith(patch)} />,
      );
    expect(chip(LIVE)).toContain("0:06");
    expect(chip(LIVE)).toContain("rounded-full bg-live");
    expect(chip(PAUSED)).toContain("bg-muted-foreground");
    expect(chip(INTERRUPTED)).toContain("border-[1.5px]");
    expect(chip(INTERRUPTED)).not.toContain("bg-live");
  });
});
