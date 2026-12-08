import { useState } from "react";
import {
  AudioLinesIcon,
  BanIcon,
  CheckIcon,
  CpuIcon,
  FileTextIcon,
  FolderIcon,
  FolderLockIcon,
  HardDriveIcon,
  KeyRoundIcon,
  LockIcon,
  MicIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";

type SceneId = "memory" | "calls" | "feed" | "private-ai";

interface SceneMeta {
  id: SceneId;
  label: string;
  sidebarLabel: string;
  shortLabel: string;
  badge?: string;
  caption: string;
  icon: typeof SparklesIcon;
}

const SCENES: readonly SceneMeta[] = [
  {
    id: "memory",
    label: "Your Space & AIs",
    sidebarLabel: "Your Space",
    shortLabel: "Space",
    caption: "Keep sensitive folders sealed, and toggle scoped access for any AI or coding agent in one tap.",
    icon: FolderLockIcon,
  },
  {
    id: "calls",
    label: "Private Voice & Calls",
    sidebarLabel: "Voice & Calls",
    shortLabel: "Capture",
    caption: "Capture voice notes and in-person talks anywhere, record computer calls without bots on the Mac app, or sync Meet & Granola.",
    icon: MicIcon,
  },
  {
    id: "feed",
    label: "1-Tap Agent Feed",
    sidebarLabel: "Agent Feed",
    shortLabel: "Feed",
    badge: "2",
    caption: "In Chat, you babysit threads. In your Feed, agents bring finished briefs and 1-tap decisions to you — then clear to zero.",
    icon: SparklesIcon,
  },
  {
    id: "private-ai",
    label: "Built-in Private AI",
    sidebarLabel: "Private AI",
    shortLabel: "Private AI",
    caption: "Ready on Day 1 with zero setup: ask across your meetings, notes, and docs inside zero-retention confidential compute.",
    icon: ShieldCheckIcon,
  },
];

const WAVE_BARS = [
  24, 44, 68, 38, 82, 92, 60, 34, 52, 78, 95, 66, 42, 74, 86, 56, 30, 48, 84, 72, 46, 90, 64, 36,
  76, 58, 32, 68, 88, 52, 40, 74, 94, 62, 35, 54, 80, 70, 44, 86, 58, 34, 64, 82, 48, 36, 72, 50,
  30, 62, 78, 44, 34, 56, 40, 28,
];

export function WelcomeShowcase() {
  const [scene, setScene] = useState<SceneId>("memory");
  const [grants, setGrants] = useState({
    everydayAi: true,
    codingAgent: true,
  });
  const [builderDecision, setBuilderDecision] = useState<"approve" | "hold" | null>(null);
  const [devDecision, setDevDecision] = useState<"approve" | "hold" | null>(null);

  const remainingFeedCount = (builderDecision === null ? 1 : 0) + (devDecision === null ? 1 : 0);
  const activeScene = SCENES.find((s) => s.id === scene) ?? SCENES[0]!;

  return (
    <section aria-label="Demo feed" className="mt-8">
      {/* Top scene switcher pills */}
      <div
        role="tablist"
        aria-label="TinyCloud One capabilities"
        className="flex flex-wrap items-center gap-1.5 sm:gap-2"
      >
        {SCENES.map((item) => {
          const Icon = item.icon;
          const active = item.id === scene;
          const showCount = item.id === "feed" ? remainingFeedCount : item.badge ? Number(item.badge) : 0;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setScene(item.id)}
              className={cn(
                "tap-transparent inline-flex min-h-11 items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors duration-100 fine:min-h-9",
                active
                  ? "border-foreground bg-foreground text-background shadow-sm"
                  : "border-border bg-card text-muted-foreground hover:border-foreground/30 hover:text-foreground",
              )}
            >
              <Icon aria-hidden className="size-4 shrink-0" />
              <span className="hidden sm:inline">{item.label}</span>
              <span className="sm:hidden">{item.shortLabel}</span>
              {item.id === "feed" && (
                <span
                  className={cn(
                    "ml-0.5 inline-flex size-5 items-center justify-center rounded-full text-xs font-semibold",
                    active ? "bg-background/20 text-background" : "bg-surface-2 text-foreground",
                  )}
                >
                  {showCount > 0 ? showCount : <CheckIcon aria-hidden className="size-3" />}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <p className="mt-2.5 text-sm text-muted-foreground">{activeScene.caption}</p>

      {/* Realistic TinyCloud One App Frame */}
      <div className="mt-3.5 overflow-hidden rounded-2xl border border-border bg-card shadow-[0_20px_50px_-20px_rgba(0,0,0,0.18)] dark:shadow-[0_24px_60px_-20px_rgba(0,0,0,0.65)]">
        {/* Window Chrome Bar */}
        <div className="flex items-center justify-between border-b border-border/80 bg-chrome px-4 py-2.5">
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5" aria-hidden="true">
              <span className="size-2.5 rounded-full bg-border" />
              <span className="size-2.5 rounded-full bg-border" />
              <span className="size-2.5 rounded-full bg-border" />
            </div>
            <span className="ml-2 text-xs font-medium text-muted-foreground">tinycloud.one</span>
          </div>
          <div className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-foreground">
            <KeyRoundIcon aria-hidden className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span className="hidden sm:inline">Your space · Passkey locked</span>
            <span className="sm:hidden">Passkey locked</span>
          </div>
        </div>

        {/* App Shell Split: Sidebar + Active Surface */}
        <div className="grid min-h-[410px] grid-cols-1 md:grid-cols-[216px_minmax(0,1fr)]">
          {/* Simulated TinyCloud One Sidebar (Desktop) */}
          <aside
            aria-hidden="true"
            className="hidden flex-col justify-between border-r border-border/70 bg-chrome/70 p-3 md:flex"
          >
            <div className="space-y-1">
              {SCENES.map((item) => {
                const Icon = item.icon;
                const active = item.id === scene;
                return (
                  <button
                    key={item.id}
                    type="button"
                    tabIndex={-1}
                    onClick={() => setScene(item.id)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors",
                      active
                        ? "bg-selected font-semibold text-foreground"
                        : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
                    )}
                  >
                    <Icon className="size-4 shrink-0" />
                    <span className="flex-1 truncate">{item.sidebarLabel}</span>
                    {item.id === "feed" && (
                      <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-foreground px-1.5 py-0.5 text-[11px] font-semibold leading-none text-background">
                        {remainingFeedCount > 0 ? remainingFeedCount : <CheckIcon className="size-3" />}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="rounded-xl border border-border/80 bg-background p-2.5">
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <span className="size-2 rounded-full bg-emerald-500" />
                <span>Private AI + owned memory</span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                Ready on Day 1 · Zero third-party sharing
              </p>
            </div>
          </aside>

          {/* Main Interactive Surface */}
          <div className="bg-background p-4 sm:p-6">
            {/* TAB 1: YOUR SPACE & AIs — Visual Vault + Live Bridges */}
            {scene === "memory" && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-display text-lg font-semibold text-foreground">
                    AIs and agents connect to your space — not the other way around
                  </h3>
                  <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs font-medium text-muted-foreground">
                    Toggle a bridge
                  </span>
                </div>

                <div className="grid grid-cols-1 items-stretch gap-3 lg:grid-cols-[1fr_auto_1.15fr]">
                  {/* Left: Your Sealed Vault */}
                  <div className="flex flex-col justify-between rounded-xl border border-emerald-500/30 bg-card p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
                        <FolderLockIcon aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />
                        Your TinyCloud
                      </span>
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                        Passkey
                      </span>
                    </div>

                    <div className="mt-3 space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-2/60 px-2.5 py-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <MicIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                          Voice &amp; Call Recordings
                        </span>
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
                          <LockIcon aria-hidden className="size-3" />
                          Sealed
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-2/60 px-2.5 py-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <FileTextIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                          Personal, Health &amp; Finances
                        </span>
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
                          <LockIcon aria-hidden className="size-3" />
                          Sealed
                        </span>
                      </div>
                      <div
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors",
                          grants.everydayAi || grants.codingAgent
                            ? "border-foreground/25 bg-card"
                            : "border-border/70 bg-surface-2/60",
                        )}
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                          Project Memory &amp; Feed
                        </span>
                        <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                          {grants.everydayAi || grants.codingAgent ? (
                            "Scoped"
                          ) : (
                            <>
                              <LockIcon aria-hidden className="size-3" />
                              Closed
                            </>
                          )}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Center Visual Connector */}
                  <div aria-hidden="true" className="hidden flex-col items-center justify-center gap-1 lg:flex">
                    <div className="size-2 rounded-full bg-emerald-500" />
                    <div
                      className={cn(
                        "h-0.5 w-7 transition-colors",
                        grants.everydayAi || grants.codingAgent ? "bg-foreground" : "bg-border",
                      )}
                    />
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {grants.everydayAi || grants.codingAgent ? "1h lease" : "cut"}
                    </span>
                  </div>

                  {/* Right: Connected Intelligence */}
                  <div className="flex flex-col justify-between gap-2.5">
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] px-3.5 py-2.5">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-foreground">Built-in Private AI</p>
                        <p className="text-xs text-muted-foreground">Confidential compute · 0 setup</p>
                      </div>
                      <span className="shrink-0 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        Always ready
                      </span>
                    </div>

                    {[
                      {
                        key: "everydayAi" as const,
                        name: "Claude · ChatGPT · Grok",
                        scope: "Project memory only — sealed folders stay hidden",
                      },
                      {
                        key: "codingAgent" as const,
                        name: "Codex · Claude Code · Paseo",
                        scope: "Feed briefs & 1-tap approvals only",
                      },
                    ].map((row) => {
                      const on = grants[row.key];
                      return (
                        <div
                          key={row.key}
                          className={cn(
                            "flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-all",
                            on ? "border-border bg-card" : "border-dashed border-border bg-surface-2/40 opacity-75",
                          )}
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-foreground">{row.name}</p>
                            <p className="truncate text-xs text-muted-foreground">{row.scope}</p>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={on}
                            aria-label={`Toggle ${row.name}`}
                            onClick={() => setGrants((prev) => ({ ...prev, [row.key]: !prev[row.key] }))}
                            className={cn(
                              "tap-transparent inline-flex min-h-9 shrink-0 items-center rounded-full border px-3 text-xs font-semibold transition-colors",
                              on
                                ? "border-foreground bg-foreground text-background"
                                : "border-border bg-surface-2 text-muted-foreground",
                            )}
                          >
                            {on ? "Allowed" : "Revoked"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* TAB 2: PRIVATE VOICE & CALLS — Honest Multi-Surface Capture */}
            {scene === "calls" && (
              <div className="space-y-4">
                {/* Visual 3-Stop Signal Route */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-chrome/60 px-3.5 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1">
                      <MicIcon aria-hidden className="size-3 text-emerald-600 dark:text-emerald-400" />
                      Mic &amp; Mac Audio (0 bots)
                    </span>
                    <span aria-hidden="true" className="text-muted-foreground">→</span>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 font-semibold text-emerald-700 dark:text-emerald-300">
                      <HardDriveIcon aria-hidden className="size-3" />
                      Local or Sealed Enclave
                    </span>
                    <span aria-hidden="true" className="text-muted-foreground">→</span>
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1">
                      <SparklesIcon aria-hidden className="size-3" />
                      Your Space
                    </span>
                  </div>

                  <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-2.5 py-1 font-semibold text-muted-foreground">
                    <BanIcon aria-hidden className="size-3" />
                    Never shared with 3rd parties
                  </span>
                </div>

                {/* Waveform + Live Diarization Visual */}
                <div className="rounded-xl border border-border bg-card p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="grid size-8 place-items-center rounded-full bg-foreground text-background">
                        <AudioLinesIcon aria-hidden className="size-4" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-foreground">Enterprise Pilot Review · Maya Lin</p>
                        <p className="text-xs text-muted-foreground">
                          38:14 · Mac app system + mic capture · On-device Whisper transcript
                        </p>
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-2 px-2 py-1 font-mono text-xs text-foreground">
                      <LockIcon aria-hidden className="size-3 text-emerald-600 dark:text-emerald-400" />
                      0 bots in call
                    </span>
                  </div>

                  <div aria-hidden="true" className="mt-4 flex h-11 items-center justify-between gap-[3px] rounded-lg bg-surface-2/70 px-3.5">
                    {WAVE_BARS.map((height, idx) => (
                      <span
                        key={idx}
                        style={{ height: `${Math.max(6, Math.round(height * 0.34))}px` }}
                        className={cn(
                          "w-[3px] shrink-0 rounded-full",
                          idx < 36 ? "bg-foreground" : "bg-muted-foreground/35",
                        )}
                      />
                    ))}
                  </div>

                  <div className="mt-3.5 grid gap-2 text-sm sm:grid-cols-2">
                    <div className="rounded-lg bg-surface-2/40 p-2.5">
                      <span className="font-mono text-xs text-muted-foreground">24:02 · Maya Lin</span>
                      <p className="mt-0.5 text-xs leading-relaxed text-foreground">
                        “Keep pilot data inside our own space and send terms by Friday — we’re ready.”
                      </p>
                    </div>
                    <div className="rounded-lg bg-surface-2/40 p-2.5">
                      <span className="font-mono text-xs text-muted-foreground">24:10 · You</span>
                      <p className="mt-0.5 text-xs leading-relaxed text-foreground">
                        “Deal — I’ll stage the 90-day pilot addendum right after we hang up.”
                      </p>
                    </div>
                  </div>
                </div>

                {/* Honest Platform Capabilities Strip */}
                <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-3">
                  <div className="rounded-lg border border-border/70 bg-surface-2/40 px-3 py-2">
                    <strong className="font-semibold text-foreground">Mac app:</strong> Full computer calls + in-person talks, local audio &amp; Whisper.
                  </div>
                  <div className="rounded-lg border border-border/70 bg-surface-2/40 px-3 py-2">
                    <strong className="font-semibold text-foreground">Phone &amp; Web:</strong> In-person meetings &amp; voice notes from your mic.
                  </div>
                  <div className="rounded-lg border border-border/70 bg-surface-2/40 px-3 py-2">
                    <strong className="font-semibold text-foreground">Connectors:</strong> Sync existing notes from Granola, Google Meet &amp; Fireflies.
                  </div>
                </div>
              </div>
            )}

            {/* TAB 3: 1-TAP AGENT FEED — 2-Card Queue (Builder + Developer) That Clears to Zero */}
            {scene === "feed" && (
              <div className="space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs text-muted-foreground">
                    <span>Chat = babysit threads</span>
                    {"  →  "}
                    <strong className="font-semibold text-foreground">
                      Feed = finished briefs &amp; 1-tap calls come to you
                    </strong>
                  </div>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold",
                      remainingFeedCount === 0
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                    )}
                  >
                    {remainingFeedCount === 0 ? (
                      <>
                        <CheckIcon aria-hidden className="size-3" />
                        Nothing needs you
                      </>
                    ) : (
                      `${remainingFeedCount} ${remainingFeedCount === 1 ? "needs" : "need"} you · tap to clear`
                    )}
                  </span>
                </div>

                {remainingFeedCount === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.08] p-4">
                    <div className="flex items-start gap-2.5">
                      <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-emerald-600 text-white">
                        <CheckIcon aria-hidden className="size-3" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-foreground">
                          Queue cleared — both agents kept moving while you stepped away
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Not an infinite scroll. Once answered, your Feed rests at zero.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setBuilderDecision(null);
                        setDevDecision(null);
                      }}
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-border bg-background px-3 text-xs font-semibold text-foreground hover:bg-surface-2"
                    >
                      <RotateCcwIcon aria-hidden className="size-3.5" />
                      Replay queue
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {/* Card 1: High-Agency Builder / Post-Call Follow-Up */}
                    {builderDecision === null ? (
                      <div className="rounded-xl border border-border bg-card p-3.5 shadow-sm">
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>
                            <strong className="font-semibold text-foreground">Follow-up Agent</strong> · from 11:00 call note
                          </span>
                          <span className="rounded-full bg-surface-2 px-2 py-0.5 font-medium text-foreground">
                            Post-call action
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm font-semibold text-foreground">
                          Send Maya the 90-day pilot terms you agreed on at 24:10?
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => setBuilderDecision("approve")}
                            className="tap-transparent inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-foreground px-3.5 py-1.5 text-xs font-semibold text-background hover:opacity-90 fine:min-h-8"
                          >
                            <CheckIcon aria-hidden className="size-3.5" />
                            Approve &amp; stage
                          </button>
                          <button
                            type="button"
                            onClick={() => setBuilderDecision("hold")}
                            className="tap-transparent inline-flex min-h-11 items-center rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-surface-2 fine:min-h-8"
                          >
                            Hold for tomorrow
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 rounded-xl border border-border/70 bg-surface-2/50 px-3.5 py-2 text-xs text-muted-foreground">
                        <CheckIcon aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>Follow-up Agent unblocked ({builderDecision === "approve" ? "draft staged" : "held"})</span>
                      </div>
                    )}

                    {/* Card 2: Developer / Background Coding Agent */}
                    {devDecision === null ? (
                      <div className="rounded-xl border border-border bg-card p-3.5 shadow-sm">
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>
                            <strong className="font-semibold text-foreground">Coding Agent</strong> · Paseo / Codex
                          </span>
                          <span className="rounded-full bg-surface-2 px-2 py-0.5 font-medium text-foreground">
                            On the go
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm font-semibold text-foreground">
                          42/42 checks green on auth refactor — merge PR #128 to main?
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => setDevDecision("approve")}
                            className="tap-transparent inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-foreground px-3.5 py-1.5 text-xs font-semibold text-background hover:opacity-90 fine:min-h-8"
                          >
                            <CheckIcon aria-hidden className="size-3.5" />
                            Approve merge
                          </button>
                          <button
                            type="button"
                            onClick={() => setDevDecision("hold")}
                            className="tap-transparent inline-flex min-h-11 items-center rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-surface-2 fine:min-h-8"
                          >
                            Hold for laptop
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 rounded-xl border border-border/70 bg-surface-2/50 px-3.5 py-2 text-xs text-muted-foreground">
                        <CheckIcon aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>Coding Agent unblocked ({devDecision === "approve" ? "PR merged" : "held"})</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* TAB 4: BUILT-IN PRIVATE AI */}
            {scene === "private-ai" && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-display text-lg font-semibold text-foreground">
                    Ask freely across the sensitive context you won&apos;t paste into public AI
                  </h3>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    <CpuIcon aria-hidden className="size-3.5" />
                    TEE Verified · Zero retention
                  </span>
                </div>

                <div className="space-y-3 rounded-xl border border-border bg-card p-4">
                  <div className="ml-auto max-w-[85%] rounded-2xl bg-foreground px-3.5 py-2.5 text-sm text-background">
                    Where did we land on pilot pricing across my calls this month, and does anything conflict with Q4-Pricing.pdf?
                  </div>

                  <div className="space-y-2 rounded-2xl bg-surface-2/65 p-3.5 text-sm leading-relaxed text-foreground">
                    <p>
                      <strong>Aligned:</strong> Maya&apos;s 90-day pilot matches slide 11 of{" "}
                      <span className="font-mono text-xs">Q4-Pricing.pdf</span>.{" "}
                      <strong>Flag:</strong> Alex mentioned 120 days on Nov 28 — clarify before Friday.
                    </p>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        Call Note · Maya 24:10
                      </span>
                      <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        Call Note · Alex 18:44
                      </span>
                      <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        Drive · Q4-Pricing.pdf
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
