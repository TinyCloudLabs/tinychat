import { afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { installFakeClock } from "@/test/fakeClock.fixture";
import { AdaptiveBlocks } from "./AdaptiveBlocks";
import { resolveScheduleStatuses } from "./ScheduleBlockView";
import { formatTimerSeconds } from "./TimerBlockView";

let restore: (() => void) | undefined;
const roots = new Set<{ root: Root; host: HTMLElement }>();

afterEach(async () => {
  for (const { root, host } of roots) {
    await act(async () => root.unmount());
    host.remove();
  }
  roots.clear();
  try { window.localStorage?.clear(); } catch { /* ignore */ }
  restore?.();
  restore = undefined;
});

async function mount(node: React.ReactElement) {
  restore ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add({ root, host });
  await act(async () => root.render(node));
  return host;
}

const findButton = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

test("formatTimerSeconds formats minutes and hours cleanly", () => {
  expect(formatTimerSeconds(0)).toBe("00:00");
  expect(formatTimerSeconds(600)).toBe("10:00");
  expect(formatTimerSeconds(65)).toBe("01:05");
  expect(formatTimerSeconds(3661)).toBe("1:01:01");
});

test("resolveScheduleStatuses infers past, now, next, and upcoming from clock", () => {
  const nowMs = Date.parse("2026-12-05T10:15:00Z");
  const statuses = resolveScheduleStatuses(
    [
      { start: "2026-12-05T08:00:00Z", end: "2026-12-05T08:30:00Z", title: "Done" },
      { start: "2026-12-05T10:00:00Z", end: "2026-12-05T10:45:00Z", title: "Current" },
      { start: "2026-12-05T12:00:00Z", title: "Later" },
    ],
    nowMs,
  );
  expect(statuses).toEqual(["past", "now", "upcoming"]);

  const beforeNext = resolveScheduleStatuses(
    [
      { start: "2026-12-05T08:00:00Z", end: "2026-12-05T08:30:00Z", title: "Done" },
      { start: "2026-12-05T11:00:00Z", title: "Soon" },
      { start: "2026-12-05T14:00:00Z", title: "Afternoon" },
    ],
    nowMs,
  );
  expect(beforeNext).toEqual(["past", "next", "upcoming"]);
});

test("AdaptiveBlocks returns null for empty or unknown blocks", async () => {
  const host = await mount(
    <AdaptiveBlocks
      payload={{ blocks: [{ type: "unknown-widget", foo: "bar" }] }}
      cardKey="card-empty"
      nowMs={Date.now()}
      trusted
    />,
  );
  expect(host.querySelector("[data-adaptive-blocks]")).toBeNull();
});

test("Timer block supports presets, countdown, and quiet one-tap Log session (never auto-logs)", async () => {
  const onLog = mock(async () => {});
  const host = await mount(
    <AdaptiveBlocks
      cardKey="card-timer-1"
      nowMs={Date.now()}
      trusted
      onLogSession={onLog}
      payload={{
        display: { windows: ["evening"] },
        blocks: [
          {
            type: "timer",
            id: "med-1",
            label: "Evening breathwork",
            durationSec: 600,
            presetsSec: [300, 600, 900],
            chime: false,
            logCompletion: true,
          },
        ],
      }}
    />,
  );

  expect(host.querySelector('[data-testid="timer-digits"]')?.textContent).toBe("10:00");
  // Log session must NOT appear before the timer has been run and must never auto-log.
  expect(findButton(host, "Log session")).toBeUndefined();
  expect(onLog).not.toHaveBeenCalled();

  // Switch preset to 5m
  const preset5 = findButton(host, "5m");
  expect(preset5).toBeDefined();
  await act(async () => { preset5!.click(); });
  expect(host.querySelector('[data-testid="timer-digits"]')?.textContent).toBe("05:00");

  // Start, let 1.1s pass, pause, then verify quiet one-tap Log session appears without auto-logging
  const startBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Start Evening breathwork"]')!;
  await act(async () => { startBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 1150)); });
  const pauseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Pause Evening breathwork"]')!;
  await act(async () => { pauseBtn.click(); });

  expect(onLog).not.toHaveBeenCalled();
  const logBtn = findButton(host, "Log session");
  expect(logBtn).toBeDefined();
  await act(async () => { logBtn!.click(); });

  expect(onLog).toHaveBeenCalledTimes(1);
  expect(findButton(host, "Session log sent")?.disabled).toBe(true);
});

test("timers without a trusted destination still run but never offer to send a log", async () => {
  const onLog = mock(async () => {});
  const payload = { blocks: [{ type: "timer", id: "timer", label: "Focus", durationSec: 15, chime: false }] };
  const preview = await mount(<AdaptiveBlocks payload={payload} cardKey="preview" nowMs={Date.now()} trusted />);
  const untrusted = await mount(<AdaptiveBlocks payload={payload} cardKey="other" nowMs={Date.now()} onLogSession={onLog} />);
  const clock = installFakeClock();
  try {
    for (const host of [preview, untrusted]) {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Start Focus"]')!.click());
    }
    await clock.advance(15_000);
    for (const host of [preview, untrusted]) {
      expect(host.querySelector('[data-testid="timer-digits"]')?.textContent).toBe("00:00");
      expect(findButton(host, "Log session")).toBeUndefined();
      expect(host.textContent).not.toContain("Session log sent");
    }
    expect(onLog).not.toHaveBeenCalled();
  } finally { clock.restore(); }
});

test("a failed timer log stays retryable and only a confirmed send shows success", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const onLog = mock(async () => { throw new Error("offline"); }).mockImplementationOnce(() => pending);
  const payload = { blocks: [{ type: "timer", id: "work", label: "Focus", durationSec: 60, chime: false }] };
  const host = await mount(<AdaptiveBlocks payload={payload} cardKey="log" nowMs={Date.now()} trusted onLogSession={onLog} />);
  const clock = installFakeClock();
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Start Focus"]')!.click());
    await clock.advance(2_000);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Pause Focus"]')!.click());
    await act(async () => findButton(host, "Log session")!.click());
    expect(findButton(host, "Sending…")?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Reset Focus"]')?.disabled).toBe(true);
    expect(host.textContent).not.toContain("Session log sent");
    await act(async () => { finish(); });
    expect(findButton(host, "Session log sent")?.disabled).toBe(true);
    expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ elapsedSec: 2, durationSec: 60 }));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reset Focus"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Start Focus"]')!.click());
    await clock.advance(60_000);
    await act(async () => findButton(host, "Log session")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not send");
    expect(findButton(host, "Log session")?.disabled).toBe(false);
    expect(host.textContent).not.toContain("Session log sent");
  } finally { clock.restore(); }
});

test("Excerpt block renders Gene Keys spectrum, passage disclosure, and trusted Discuss with Main handoff", async () => {
  const onDiscuss = mock(() => {});
  const payload = {
    blocks: [
      {
        type: "excerpt",
        source: "Gene Keys · Key 22 (Life's Work)",
        spectrum: { shadow: "Dishonour", gift: "Graciousness", siddhi: "Grace" },
        heading: "Gene Keys · Key 22",
        quote: "Offer what is yours to give without keeping score.",
        relevance: "Three calls today ask for calm judgement.",
        expandableBody: "Graciousness meets friction without closing down.",
        chatPrompt: "Help me reflect on Gene Key 22 ahead of today's meetings.",
      },
    ],
  };

  // Untrusted sender hides Discuss with Main action
  const untrustedHost = await mount(
    <AdaptiveBlocks cardKey="gk-untrusted" nowMs={Date.now()} trusted={false} onDiscussWithMain={onDiscuss} payload={payload} />,
  );
  expect(untrustedHost.textContent).toContain("Shadow · Dishonour");
  expect(untrustedHost.textContent).toContain("Gift · Graciousness");
  expect(untrustedHost.textContent).toContain("Siddhi · Grace");
  expect(untrustedHost.textContent).not.toContain("Discuss with Main");

  // Trusted sender reveals Discuss with Main and expandable passage
  const trustedHost = await mount(
    <AdaptiveBlocks cardKey="gk-trusted" nowMs={Date.now()} trusted onDiscussWithMain={onDiscuss} payload={payload} />,
  );
  expect(trustedHost.textContent).not.toContain("Graciousness meets friction");
  const readBtn = findButton(trustedHost, "Read passage")!;
  await act(async () => { readBtn.click(); });
  expect(trustedHost.textContent).toContain("Graciousness meets friction");

  const discussBtn = [...trustedHost.querySelectorAll("button")].find((b) => b.textContent?.includes("Discuss with Main"))!;
  await act(async () => { discussBtn.click(); });
  expect(onDiscuss).toHaveBeenCalledWith("Help me reflect on Gene Key 22 ahead of today's meetings.");
});

test("Metrics, Schedule, and Digest blocks render data, sparklines, safe join links, and collapse toggles", async () => {
  const onOpenRef = mock(() => {});
  const host = await mount(
    <AdaptiveBlocks
      cardKey="combo-1"
      nowMs={Date.parse("2026-12-05T12:30:00Z")}
      trusted
      resolveCardRef={ref => ref.cardId === "c-1" ? () => onOpenRef(ref) : undefined}
      payload={{
        blocks: [
          {
            type: "metrics",
            title: "Sleep & readiness",
            items: [
              { label: "Sleep", value: "7h 42m", delta: "+34m vs 7d", tone: "good", sparkline: [6.8, 7.1, 7.4, 7.7] },
              { label: "HRV", value: "68 ms" },
            ],
          },
          {
            type: "schedule",
            title: "Today's meetings",
            items: [
              { start: "2026-12-05T13:00:00Z", title: "Acme Contract Review", meta: "Meet · 45m", joinUrl: "https://meet.google.com/abc-defg-hij" },
              { start: "2026-12-05T14:00:00Z", title: "Bad link test", joinUrl: "javascript:alert(1)" },
            ],
          },
          {
            type: "digest",
            title: "Overnight from your agents",
            items: [
              { agent: "Holden", summary: "2 threads need reply", status: "needs_you", detail: "Acme + onboarding", cardRef: { sourceId: "holden", cardId: "c-1" } },
              { agent: "Mike Ops", summary: "9 tasks closed", status: "ok", cardRef: { sourceId: "ops", cardId: "missing" } },
            ],
          },
        ],
      }}
    />,
  );

  // Metrics
  expect(host.querySelector('[data-adaptive-block="metrics"] svg path')).not.toBeNull();
  expect(host.textContent).toContain("7h 42m");
  expect(host.textContent).toContain("+34m vs 7d");

  // Schedule: safe Join link rendered, javascript: URL stripped
  const links = [...host.querySelectorAll('[data-adaptive-block="schedule"] a')];
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute("href")).toBe("https://meet.google.com/abc-defg-hij");

  // Digest: detail disclosure, cardRef jump, and collapse toggle
  expect(host.textContent).toContain("Card unavailable");
  expect([...host.querySelectorAll("button")].filter(button => button.textContent === "Open")).toHaveLength(1);
  expect(onOpenRef).not.toHaveBeenCalled();
  const openBtn = findButton(host, "Open")!;
  await act(async () => { openBtn.click(); });
  expect(onOpenRef).toHaveBeenCalledWith({ sourceId: "holden", cardId: "c-1" });

  const detailsBtn = findButton(host, "Details")!;
  await act(async () => { detailsBtn.click(); });
  expect(host.textContent).toContain("Acme + onboarding");

  const collapseBtn = findButton(host, "Collapse")!;
  await act(async () => { collapseBtn.click(); });
  expect(host.textContent).not.toContain("2 threads need reply");
  expect(findButton(host, "Expand")).toBeDefined();
});

test("Carousel block supports swipe/arrow/tab navigation, images, numbered points, and trusted Discuss with Main", async () => {
  const onDiscuss = mock(() => {});
  const host = await mount(
    <AdaptiveBlocks
      cardKey="carousel-1"
      nowMs={Date.now()}
      trusted
      onDiscussWithMain={onDiscuss}
      payload={{
        blocks: [
          {
            type: "carousel",
            topic: "Gene Keys · Key 22",
            readTime: "2 min",
            slides: [
              {
                kind: "cover",
                headline: "What happens when you give without keeping score?",
                spectrum: { shadow: "Dishonour", gift: "Graciousness", siddhi: "Grace" },
                image: { url: "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/0.jpg", alt: "Twilight sky" },
              },
              {
                kind: "figure",
                image: { url: "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/1.jpg", alt: "Limestone arches" },
                caption: "Grace meets tension without closing down",
                source: "Study 22.2 · Kyoto",
                badge: "Figure 1",
              },
              {
                kind: "points",
                kicker: "Three meetings",
                title: "Bring Key 22 into the room",
                items: [
                  { heading: "13:00 · Acme", body: "Offer clear judgement upfront." },
                  { heading: "14:30 · 1:1", body: "Stay open when friction surfaces." },
                ],
              },
              {
                kind: "quote",
                quote: "Offer what is yours to give.",
                note: "Want to unpack before 13:00?",
                chatPrompt: "Discuss Key 22",
              },
            ],
          },
        ],
      }}
    />,
  );

  expect(host.querySelector('[data-testid="carousel-counter"]')?.textContent).toBe("1 / 4");
  expect(host.textContent).toContain("What happens when you give without keeping score?");

  const nextBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Next slide"]')!;
  await act(async () => { nextBtn.click(); });
  expect(host.querySelector('[data-testid="carousel-counter"]')?.textContent).toBe("2 / 4");
  expect(host.querySelector('[data-slide-kind="figure"] img')?.getAttribute("src")).toBe(
    "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/1.jpg",
  );

  await act(async () => { nextBtn.click(); });
  expect(host.querySelector('[data-testid="carousel-counter"]')?.textContent).toBe("3 / 4");
  expect(host.textContent).toContain("13:00 · Acme");

  await act(async () => { nextBtn.click(); });
  expect(host.querySelector('[data-testid="carousel-counter"]')?.textContent).toBe("4 / 4");
  const discussBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Discuss with Main"))!;
  await act(async () => { discussBtn.click(); });
  expect(onDiscuss).toHaveBeenCalledWith("Discuss Key 22");
});

test("Metrics and Timer blocks render safe images and gate suspicious high-entropy URLs behind user consent", async () => {
  const host = await mount(
    <AdaptiveBlocks
      cardKey="img-blocks-1"
      nowMs={Date.now()}
      trusted
      payload={{
        blocks: [
          {
            type: "metrics",
            title: "Sleep & morning brief",
            summary: "Restorative sleep rose 18%.",
            image: {
              url: "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/3.jpg",
              alt: "Sunrise hills",
              caption: "Morning Brief · Recovery Good",
            },
            items: [{ label: "Sleep", value: "7h 42m", delta: "+34m vs 7d", tone: "good" }],
          },
          {
            type: "timer",
            id: "med-img",
            label: "Evening calm",
            durationSec: 600,
            image: {
              url: "https://unknown-tracker.example/pixel.png?secret_note=this_is_a_very_long_exfiltrated_sentence_with_many_words_and_data",
              alt: "Gated image",
            },
          },
        ],
      }}
    />,
  );

  expect(host.querySelector('[data-adaptive-block="metrics"] img')?.getAttribute("src")).toBe(
    "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/3.jpg",
  );
  expect(host.textContent).toContain("Morning Brief · Recovery Good");
  // Suspicious query-bearing URL must NOT auto-load; it shows TinyCloud One's Load consent button.
  expect(host.querySelector('[data-adaptive-block="timer"] img')).toBeNull();
  expect(host.textContent).toContain("Load image from unknown-tracker.example?");
});
