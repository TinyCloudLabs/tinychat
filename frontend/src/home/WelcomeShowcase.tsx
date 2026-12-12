import { useId, useMemo, useRef, useState } from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Code2Icon,
  CreditCardIcon,
  FileTextIcon,
  FolderIcon,
  HeartPulseIcon,
  LockIcon,
  MicIcon,
  PlaneIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";

import { AppGlyph, AppTileIcon } from "@/apps/icons";
import { cn } from "@/lib/utils";
import {
  ClaudeLogo,
  CursorLogo,
  GeminiLogo,
  GrokLogo,
  OpenAILogo,
} from "./ProviderLogos";

type CardLens = "tradeoffs" | "brief" | "quotes";
type SourceKind = "call" | "model";
type PricingDecision = "Hold current pricing" | "Pilot on 5 accounts";
type GateChoice = "pending" | "redacted" | "private" | "folder";
type ExternalAgentId = "grok" | "gemini" | "cursor";
type FeedFilter = "all" | "vault" | "lifeops" | "external";
type FolderId =
  | "/calls"
  | "/finance"
  | "/q3-strategy"
  | "/checkout"
  | "/health"
  | "/lifeops"
  | "/market-notes";

interface DatabaseCollection {
  id: FolderId;
  label: string;
  detail: string;
  glyph: "recording" | "drive" | "credentials" | "connectors" | "ledger" | "courier";
}

interface FeedCardMeta {
  id: string;
  title: string;
  lane: "vault" | "external";
  lifeops?: boolean;
  agentLabel: string;
  folders: readonly FolderId[];
}

const DATABASE_COLLECTIONS: readonly DatabaseCollection[] = [
  { id: "/calls", label: "Calls & Voice", detail: "Mac & mobile", glyph: "recording" },
  { id: "/finance", label: "Finance", detail: "Runway & renewals", glyph: "drive" },
  { id: "/q3-strategy", label: "Q3 Strategy", detail: "Plans & launch docs", glyph: "credentials" },
  { id: "/checkout", label: "Code & Repos", detail: "Connected workspace", glyph: "connectors" },
  { id: "/health", label: "Health & Sleep", detail: "Wearables & labs", glyph: "ledger" },
  { id: "/lifeops", label: "Life & Family", detail: "Trips & logistics", glyph: "courier" },
];

const EXTRA_COLLECTION: DatabaseCollection = {
  id: "/market-notes",
  label: "Market Notes",
  detail: "Shared folder",
  glyph: "drive",
};

const FOLDER_LABELS: Record<FolderId, string> = {
  "/calls": "Calls & Voice",
  "/finance": "Finance",
  "/q3-strategy": "Q3 Strategy",
  "/checkout": "Code & Repos",
  "/health": "Health & Sleep",
  "/lifeops": "Life & Family",
  "/market-notes": "Market Notes",
};

const PRICING_OPTIONS: readonly {
  id: string;
  label: PricingDecision;
  tag?: string;
  summary: string;
  metrics: readonly { name: string; value: string; fill: number; highlight?: boolean }[];
}[] = [
  {
    id: "hold",
    label: "Hold current pricing",
    summary: "Keep existing bundle through Q3.",
    metrics: [
      { name: "Sales cycle", value: "2.1 wks", fill: 84 },
      { name: "Margin lift", value: "+0%", fill: 34 },
      { name: "Runway", value: "12 mo", fill: 58 },
    ],
  },
  {
    id: "pilot",
    label: "Pilot on 5 accounts",
    tag: "Best fit",
    summary: "Test enterprise tier with warm pipeline first.",
    metrics: [
      { name: "Rollout risk", value: "Low (5 deals)", fill: 82 },
      { name: "Margin lift", value: "+14%", fill: 92, highlight: true },
      { name: "Runway", value: "+4 mo", fill: 96, highlight: true },
    ],
  },
];

const RECOVERY_DAYS = [
  { day: "Sat", score: 86, dipped: false },
  { day: "Sun", score: 84, dipped: false },
  { day: "Mon", score: 82, dipped: false },
  { day: "Tue", score: 79, dipped: false },
  { day: "Wed", score: 71, dipped: true },
  { day: "Thu", score: 66, dipped: true },
  { day: "Fri", score: 68, dipped: true },
] as const;

const TRAVEL_STOPS = [
  { date: "Oct 18", title: "SFO to HND", status: "Confirmed" },
  { date: "Oct 19", title: "Ryokan check-in", status: "Booked" },
  { date: "Oct 21", title: "Kyoto rail pass", status: "Seats open" },
] as const;

const VOICE_NEXT_MOVES = [
  "Draft partner follow-up from Tuesday call",
  "Save positioning note to Q3 Strategy",
  "Keep pricing model inside private database",
] as const;

const WAVEFORM_BARS = [
  12, 22, 16, 30, 38, 24, 18, 34, 42, 28, 16, 26, 36, 44, 30, 20, 14, 28, 36, 22, 16, 24, 32, 18, 12,
] as const;

const ONBOARDABLE_AGENTS: Record<
  ExternalAgentId,
  {
    name: string;
    Logo: typeof GrokLogo;
    headline: string;
    summary: string;
    bullets: readonly { label: string; value: string }[];
  }
> = {
  grok: {
    name: "Grok",
    Logo: GrokLogo,
    headline: "3 competitor pricing shifts surfaced from Market Notes.",
    summary: "Cross-checked Q3 positioning drafts inside Market Notes. Saw nothing outside this folder.",
    bullets: [
      { label: "Median team seat shift", value: "+18% MoM" },
      { label: "Annual lock-in push", value: "2 rivals" },
      { label: "Suggested response", value: "Pilot bundle" },
    ],
  },
  gemini: {
    name: "Gemini",
    Logo: GeminiLogo,
    headline: "Launch positioning brief structured from Market Notes.",
    summary: "Grouped 14 customer interview snippets inside Market Notes into three buyer objections.",
    bullets: [
      { label: "Top buyer objection", value: "Key setup" },
      { label: "Win theme", value: "Any agent" },
      { label: "Draft status", value: "Ready to file" },
    ],
  },
  cursor: {
    name: "Cursor",
    Logo: CursorLogo,
    headline: "2 onboarding copy patches prepared from Market Notes.",
    summary: "Aligned hero headline and interactive tour copy with your latest notes inside Market Notes.",
    bullets: [
      { label: "Files touched", value: "2 diffs" },
      { label: "Vault reads outside folder", value: "0 blocked" },
      { label: "Checks", value: "Passed" },
    ],
  },
};

const CODEX_DIFF = [
  "- const totals = await recomputeCartSequential(cartId);",
  "+ const [totals, shipping] = await Promise.all([",
  "+   readCachedTotals(cartId),",
  "+   quoteShipping(cartId),",
  "+ ]);",
] as const;

export function WelcomeShowcase() {
  const uid = useId().replace(/:/g, "");
  const feedRef = useRef<HTMLDivElement>(null);

  const [feedFilter, setFeedFilter] = useState<FeedFilter>("all");
  const [activeCardId, setActiveCardId] = useState<string>("pricing");

  const [lens, setLens] = useState<CardLens>("tradeoffs");
  const [focusedSource, setFocusedSource] = useState<SourceKind>("call");
  const [pricingPick, setPricingPick] = useState<PricingDecision | null>(null);

  const [healthActions, setHealthActions] = useState<string[]>([]);
  const [gateChoice, setGateChoice] = useState<GateChoice>("pending");
  const [travelActions, setTravelActions] = useState<string[]>([]);
  const [codexApproved, setCodexApproved] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [cancelIdleRenewal, setCancelIdleRenewal] = useState(false);
  const [checkedVoiceMoves, setCheckedVoiceMoves] = useState<string[]>([]);

  const [onboardedAgents, setOnboardedAgents] = useState<ExternalAgentId[]>([]);
  const [savedAgents, setSavedAgents] = useState<ExternalAgentId[]>([]);

  const visibleCards = useMemo<FeedCardMeta[]>(() => {
    const base: FeedCardMeta[] = [
      {
        id: "pricing",
        title: "Q3 Pricing Decision",
        lane: "vault",
        agentLabel: "Private AI",
        folders: ["/calls", "/finance"],
      },
      {
        id: "lifeops-health",
        title: "Recovery & Sleep Check",
        lane: "vault",
        lifeops: true,
        agentLabel: "Private AI",
        folders: ["/health", "/lifeops"],
      },
      {
        id: "claude-gate",
        title: "Q3 Launch Deck",
        lane: "external",
        agentLabel: "Claude",
        folders: ["/q3-strategy"],
      },
      {
        id: "lifeops-travel",
        title: "Kyoto Trip Logistics",
        lane: "vault",
        lifeops: true,
        agentLabel: "Private AI",
        folders: ["/lifeops", "/finance"],
      },
      {
        id: "codex-pr",
        title: "Checkout PR",
        lane: "external",
        agentLabel: "Codex",
        folders: ["/checkout"],
      },
      {
        id: "lifeops-renewals",
        title: "Unused Renewal Alert",
        lane: "vault",
        lifeops: true,
        agentLabel: "Private AI",
        folders: ["/finance", "/lifeops"],
      },
      {
        id: "voice-note",
        title: "Private Voice Note",
        lane: "vault",
        agentLabel: "Private AI",
        folders: ["/calls"],
      },
      ...onboardedAgents.map((agentId) => ({
        id: `onboarded-${agentId}`,
        title: `${ONBOARDABLE_AGENTS[agentId].name} · Notes`,
        lane: "external" as const,
        agentLabel: ONBOARDABLE_AGENTS[agentId].name,
        folders: ["/market-notes"] as const,
      })),
    ];
    if (feedFilter === "all") return base;
    if (feedFilter === "lifeops") return base.filter((card) => Boolean(card.lifeops));
    return base.filter((card) => card.lane === feedFilter);
  }, [feedFilter, onboardedAgents]);

  const effectiveActiveId = visibleCards.some((c) => c.id === activeCardId)
    ? activeCardId
    : (visibleCards[0]?.id ?? "pricing");

  const activeIndex = Math.max(
    0,
    visibleCards.findIndex((c) => c.id === effectiveActiveId),
  );
  const activeCard = visibleCards[activeIndex] ?? visibleCards[0];

  const collections = useMemo(() => {
    return onboardedAgents.length > 0 ? [...DATABASE_COLLECTIONS, EXTRA_COLLECTION] : DATABASE_COLLECTIONS;
  }, [onboardedAgents.length]);

  const hasInteracted =
    pricingPick !== null ||
    healthActions.length > 0 ||
    gateChoice !== "pending" ||
    travelActions.length > 0 ||
    codexApproved ||
    cancelIdleRenewal ||
    checkedVoiceMoves.length > 0 ||
    onboardedAgents.length > 0;

  const activeExternalCount =
    (gateChoice === "folder" || gateChoice === "redacted" || gateChoice === "pending" ? 1 : 0) +
    (!codexApproved ? 1 : 0) +
    onboardedAgents.length;

  function scrollToCard(cardId: string) {
    setActiveCardId(cardId);
    const container = feedRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`[data-feed-card="${cardId}"]`);
    if (target) {
      const top = Math.max(0, target.offsetTop - 16);
      container.scrollTo({ top, behavior: "smooth" });
    }
  }

  function handleFilterChange(next: FeedFilter) {
    setFeedFilter(next);
    const first =
      next === "all" || next === "vault"
        ? "pricing"
        : next === "lifeops"
          ? "lifeops-health"
          : "claude-gate";
    requestAnimationFrame(() => scrollToCard(first));
  }

  function stepCard(delta: -1 | 1) {
    const nextIdx = Math.min(visibleCards.length - 1, Math.max(0, activeIndex + delta));
    const nextCard = visibleCards[nextIdx];
    if (nextCard) scrollToCard(nextCard.id);
  }

  function handleFeedScroll() {
    const container = feedRef.current;
    if (!container || visibleCards.length === 0) return;
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 28) {
      const last = visibleCards[visibleCards.length - 1];
      if (last && last.id !== activeCardId) setActiveCardId(last.id);
      return;
    }
    const probe = container.scrollTop + container.clientHeight * 0.3;
    const nodes = container.querySelectorAll<HTMLElement>("[data-feed-card]");
    let matchedId = visibleCards[0].id;
    nodes.forEach((node) => {
      const id = node.dataset.feedCard;
      if (id && node.offsetTop <= probe) {
        matchedId = id;
      }
    });
    if (matchedId !== activeCardId) {
      setActiveCardId(matchedId);
    }
  }

  function inspectSource(source: SourceKind) {
    setFocusedSource(source);
    setLens("quotes");
    setActiveCardId("pricing");
  }

  function toggleListItem(
    value: string,
    setter: React.Dispatch<React.SetStateAction<string[]>>,
    cardId: string,
  ) {
    setActiveCardId(cardId);
    setter((prev) => (prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value]));
  }

  function handleOnboardAgent(agentId: ExternalAgentId) {
    const isAlready = onboardedAgents.includes(agentId);
    if (isAlready) {
      revokeOnboardedAgent(agentId);
      return;
    }
    setOnboardedAgents((prev) => [...prev, agentId]);
    if (feedFilter === "vault" || feedFilter === "lifeops") setFeedFilter("all");
    requestAnimationFrame(() => {
      requestAnimationFrame(() => scrollToCard(`onboarded-${agentId}`));
    });
  }

  function revokeOnboardedAgent(agentId: ExternalAgentId) {
    setOnboardedAgents((prev) => prev.filter((id) => id !== agentId));
    setSavedAgents((prev) => prev.filter((id) => id !== agentId));
    if (activeCardId === `onboarded-${agentId}`) {
      setActiveCardId("pricing");
    }
  }

  function handleFolderClick(folderId: FolderId) {
    if (feedFilter !== "all") {
      setFeedFilter("all");
    }
    requestAnimationFrame(() => {
      const targetId =
        folderId === "/calls"
          ? "pricing"
          : folderId === "/finance"
            ? "lifeops-renewals"
            : folderId === "/q3-strategy"
              ? "claude-gate"
              : folderId === "/checkout"
                ? "codex-pr"
                : folderId === "/health"
                  ? "lifeops-health"
                  : folderId === "/lifeops"
                    ? "lifeops-travel"
                    : onboardedAgents[0]
                      ? `onboarded-${onboardedAgents[0]}`
                      : "pricing";
      scrollToCard(targetId);
    });
  }

  function resetAll() {
    setFeedFilter("all");
    setLens("tradeoffs");
    setFocusedSource("call");
    setPricingPick(null);
    setHealthActions([]);
    setGateChoice("pending");
    setTravelActions([]);
    setCodexApproved(false);
    setDiffOpen(false);
    setCancelIdleRenewal(false);
    setCheckedVoiceMoves([]);
    setOnboardedAgents([]);
    setSavedAgents([]);
    requestAnimationFrame(() => scrollToCard("pricing"));
  }

  const claudeStatus =
    gateChoice === "pending"
      ? "Asking: Q3 Strategy"
      : gateChoice === "redacted"
        ? "Summary only"
        : gateChoice === "private"
          ? "No access"
          : "Q3 Strategy only";

  const codexStatus = codexApproved ? "Closed" : "Code & Repos only";
  const renewalsTotal = cancelIdleRenewal ? 480 : 640;

  const accessSummary = useMemo<{
    tone: "vault" | "external" | "closed";
    actor: string;
    tag: string;
    detail: string;
    headerLabel: string;
  }>(() => {
    const foldersUsed = activeCard?.folders ?? [];
    const folderNames = foldersUsed.map((id) => FOLDER_LABELS[id]);
    const otherCount = Math.max(0, collections.length - foldersUsed.length);

    if (activeCard?.id === "codex-pr" && codexApproved) {
      return {
        tone: "closed",
        actor: "Codex",
        tag: "Access closed",
        detail: "PR merged — Codex no longer has access to any folder.",
        headerLabel: "Codex · Access closed",
      };
    }

    if (activeCard?.id === "claude-gate" && gateChoice === "private") {
      return {
        tone: "vault",
        actor: "Private AI",
        tag: "Stays private",
        detail: "Kept inside TinyCloud. Claude sees nothing.",
        headerLabel: "Private AI · Handling Q3 Strategy privately",
      };
    }

    if (activeCard?.lane === "vault") {
      return {
        tone: "vault",
        actor: "Private AI",
        tag: "Stays private",
        detail: `Can use any of your folders. Reading ${folderNames.join(" & ")} here.`,
        headerLabel: `Private AI · Reading ${folderNames.join(", ")}`,
      };
    }

    if (activeCard?.id === "claude-gate") {
      const tag =
        gateChoice === "pending"
          ? "Asking for 1 folder"
          : gateChoice === "redacted"
            ? "Summary only"
            : "1 folder only";
      const detail =
        gateChoice === "pending"
          ? `Asking to see Q3 Strategy only. Your other ${otherCount} folders stay hidden.`
          : gateChoice === "redacted"
            ? `Got a redacted summary of Q3 Strategy. Your other ${otherCount} folders stay hidden.`
            : `Can see Q3 Strategy only. Your other ${otherCount} folders stay hidden.`;
      const headerLabel =
        gateChoice === "pending"
          ? "Claude · Asking for Q3 Strategy"
          : gateChoice === "redacted"
            ? "Claude · Summary of Q3 Strategy"
            : "Claude · Sees Q3 Strategy only";
      return { tone: "external", actor: "Claude", tag, detail, headerLabel };
    }

    if (activeCard?.id === "codex-pr") {
      return {
        tone: "external",
        actor: "Codex",
        tag: "1 folder only",
        detail: `Can see Code & Repos only. Your other ${otherCount} folders stay hidden.`,
        headerLabel: "Codex · Sees Code & Repos only",
      };
    }

    const agentName = activeCard?.agentLabel ?? "Agent";
    return {
      tone: "external",
      actor: agentName,
      tag: "1 folder only",
      detail: `Can see Market Notes only. Your other ${otherCount} folders stay hidden.`,
      headerLabel: `${agentName} · Sees Market Notes only`,
    };
  }, [activeCard, codexApproved, collections.length, gateChoice]);

  function feedCardClass(cardId: string, lane: "vault" | "external") {
    const isActive = effectiveActiveId === cardId;
    return cn(
      "relative overflow-hidden rounded-2xl border bg-white p-5 transition-all sm:p-6 dark:bg-[#151820]",
      isActive
        ? lane === "vault"
          ? "border-emerald-600/40 ring-1 ring-emerald-500/20 shadow-[0_8px_28px_-12px_rgba(16,185,129,0.22)]"
          : "border-indigo-500/45 ring-1 ring-indigo-500/20 shadow-[0_8px_28px_-12px_rgba(79,70,229,0.22)]"
        : "border-black/[0.08] opacity-85 hover:opacity-100 dark:border-white/[0.08]",
    );
  }

  function renderActiveAccent(cardId: string, lane: "vault" | "external") {
    if (effectiveActiveId !== cardId) return null;
    return (
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-3 left-0 w-[3px] rounded-r-full",
          lane === "vault" ? "bg-emerald-500" : "bg-indigo-500",
        )}
      />
    );
  }

  return (
    <>
      {/* Act A: Full-Width Longer Illustrative Scrollable Feed + Scroll-Synced Database & Agent Dock */}
      <div className="mt-10 overflow-hidden rounded-[24px] border border-black/[0.08] bg-white shadow-[0_24px_60px_-32px_rgba(15,23,42,0.18),0_2px_6px_-2px_rgba(15,23,42,0.04)] dark:border-white/[0.09] dark:bg-[#111318] dark:shadow-[0_32px_72px_-28px_rgba(0,0,0,0.82)]">
        {/* Top Chrome Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.07] bg-[#F3F2ED]/90 px-4 py-3 sm:px-6 dark:border-white/[0.08] dark:bg-[#151820]">
          <div className="flex items-center gap-2 text-xs">
            <AppGlyph id="secrets" mono className="size-4 shrink-0 text-foreground" />
            <span className="font-semibold text-foreground">TinyCloud One</span>
            <span aria-hidden className="text-muted-foreground">·</span>
            <span className="text-muted-foreground">Work &amp; LifeOps Feed</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Lane Filter Pills */}
            <div
              role="group"
              aria-label="Filter feed lane"
              className="inline-flex flex-wrap rounded-full border border-black/[0.08] bg-white/80 p-0.5 dark:border-white/[0.09] dark:bg-[#111318]"
            >
              {(
                [
                  { id: "all", label: "All" },
                  { id: "vault", label: "Vault only" },
                  { id: "lifeops", label: "LifeOps" },
                  { id: "external", label: "Onboarded" },
                ] as const
              ).map((pill) => {
                const active = feedFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleFilterChange(pill.id)}
                    className={cn(
                      "tap-transparent inline-flex min-h-9 items-center rounded-full px-2.5 text-[11px] font-semibold transition-colors fine:min-h-7",
                      active
                        ? "bg-foreground text-background"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>

            {/* Live Position + Step Scroll Controls */}
            <div className="inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-white/80 px-2 py-0.5 dark:border-white/[0.09] dark:bg-[#111318]">
              <span className="px-1.5 font-mono text-[11px] font-medium tabular-nums text-foreground">
                {String(activeIndex + 1).padStart(2, "0")} / {String(visibleCards.length).padStart(2, "0")}
              </span>
              <button
                type="button"
                aria-label="Previous feed card"
                disabled={activeIndex <= 0}
                onClick={() => stepCard(-1)}
                className="tap-transparent inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground disabled:opacity-35 dark:hover:bg-white/[0.06]"
              >
                <ChevronUpIcon aria-hidden className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Next feed card"
                disabled={activeIndex >= visibleCards.length - 1}
                onClick={() => stepCard(1)}
                className="tap-transparent inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground disabled:opacity-35 dark:hover:bg-white/[0.06]"
              >
                <ChevronDownIcon aria-hidden className="size-3.5" />
              </button>
            </div>

            {hasInteracted && (
              <button
                type="button"
                onClick={resetAll}
                className="tap-transparent inline-flex min-h-9 items-center gap-1 rounded-full border border-black/[0.08] bg-white px-2.5 text-[11px] font-medium text-foreground hover:bg-black/[0.03] fine:min-h-7 dark:border-white/[0.09] dark:bg-[#111318] dark:hover:bg-white/[0.04]"
              >
                <RotateCcwIcon aria-hidden className="size-3" />
                Replay
              </button>
            )}
          </div>
        </div>

        {/* 12-Column Interactive Split */}
        <div className="grid grid-cols-1 lg:grid-cols-12 lg:divide-x lg:divide-black/[0.07] dark:lg:divide-white/[0.08]">
          {/* Left Dock (lg:col-span-4): Scroll-Synced Database & Agent Onboarding */}
          <aside className="flex flex-col justify-between bg-[#F3F2ED]/65 p-5 sm:p-6 lg:col-span-4 dark:bg-[#14171F]">
            <div>
              {/* Section 1: Encrypted Collections */}
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                  Your database
                </p>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {collections.length} folders
                </span>
              </div>

              {/* Compact Live Access Inspector */}
              {activeCard && (
                <div
                  data-feed-access-inspector=""
                  className={cn(
                    "mt-2 rounded-xl border px-3 py-2 transition-colors",
                    accessSummary.tone === "vault"
                      ? "border-emerald-600/30 bg-emerald-500/[0.06]"
                      : accessSummary.tone === "external"
                        ? "border-indigo-500/35 bg-indigo-500/[0.06]"
                        : "border-black/[0.08] bg-white/80 dark:border-white/[0.09] dark:bg-[#111318]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          accessSummary.tone === "vault"
                            ? "bg-emerald-500"
                            : accessSummary.tone === "external"
                              ? "bg-indigo-500"
                              : "bg-muted-foreground",
                        )}
                      />
                      {accessSummary.actor}
                    </span>
                    <span
                      className={cn(
                        "rounded-full px-2 py-0.5 text-[10px] font-semibold",
                        accessSummary.tone === "vault"
                          ? "bg-emerald-600/12 text-emerald-800 dark:text-emerald-200"
                          : accessSummary.tone === "external"
                            ? "bg-indigo-500/12 text-indigo-700 dark:text-indigo-200"
                            : "bg-black/[0.06] text-muted-foreground dark:bg-white/[0.08]",
                      )}
                    >
                      {accessSummary.tag}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                    {accessSummary.detail}
                  </p>
                </div>
              )}

              <div className="mt-2.5 space-y-1.5">
                {collections.map((folder) => {
                  const isUsedByActive = activeCard?.folders.includes(folder.id) ?? false;
                  const isVaultHighlight = isUsedByActive && accessSummary.tone === "vault";
                  const isExternalHighlight = isUsedByActive && accessSummary.tone === "external";
                  const isClosedHighlight = isUsedByActive && accessSummary.tone === "closed";
                  const showHiddenLock = !isUsedByActive && accessSummary.tone !== "vault";

                  let folderBadge = "Private";
                  if (accessSummary.tone === "vault") {
                    if (isVaultHighlight) {
                      folderBadge =
                        activeCard?.id === "claude-gate" && gateChoice === "private"
                          ? "Private only"
                          : "Reading";
                    }
                  } else if (accessSummary.tone === "external") {
                    if (isExternalHighlight) {
                      if (folder.id === "/q3-strategy") {
                        folderBadge =
                          gateChoice === "pending"
                            ? "Asking"
                            : gateChoice === "redacted"
                              ? "Summary only"
                              : "Can see";
                      } else {
                        folderBadge = "Can see";
                      }
                    } else {
                      folderBadge = "Hidden";
                    }
                  } else {
                    folderBadge = isClosedHighlight ? "Closed" : "Hidden";
                  }

                  return (
                    <button
                      key={folder.id}
                      type="button"
                      onClick={() => handleFolderClick(folder.id)}
                      className={cn(
                        "tap-transparent flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-all",
                        isVaultHighlight
                          ? "border-emerald-600/35 bg-emerald-500/[0.08]"
                          : isExternalHighlight
                            ? "border-indigo-500/45 bg-indigo-500/[0.08]"
                            : isClosedHighlight
                              ? "border-black/[0.10] bg-white/80 dark:border-white/[0.12] dark:bg-[#111318]"
                              : "border-black/[0.06] bg-white/75 opacity-75 hover:border-black/[0.14] hover:opacity-100 dark:border-white/[0.07] dark:bg-[#111318]/80 dark:hover:border-white/[0.16]",
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <AppTileIcon id={folder.glyph} className="size-6 shrink-0" />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-foreground">{folder.label}</p>
                          <p className="truncate text-[11px] text-muted-foreground">{folder.detail}</p>
                        </div>
                      </div>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 text-[11px] font-medium",
                          isVaultHighlight
                            ? "text-emerald-700 dark:text-emerald-300"
                            : isExternalHighlight
                              ? "text-indigo-700 dark:text-indigo-300"
                              : "text-muted-foreground/85",
                        )}
                      >
                        {showHiddenLock && <LockIcon aria-hidden className="size-2.5 shrink-0" />}
                        {folderBadge}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Section 2: Who Has Access */}
              <div className="mt-4 border-t border-black/[0.07] pt-3.5 dark:border-white/[0.08]">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                    Who has access
                  </p>
                  <span className="text-[11px] text-muted-foreground">Click to view</span>
                </div>

                <div className="mt-2 space-y-1.5">
                  {/* Private AI */}
                  <button
                    type="button"
                    onClick={() => scrollToCard("pricing")}
                    className={cn(
                      "tap-transparent flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-left text-xs transition-colors",
                      accessSummary.tone === "vault"
                        ? "border-emerald-600/40 bg-emerald-500/[0.07]"
                        : "border-black/[0.06] bg-white/75 hover:border-black/[0.14] dark:border-white/[0.07] dark:bg-[#111318]/75",
                    )}
                  >
                    <span className="flex items-center gap-2 font-medium text-foreground">
                      <span aria-hidden className="size-2 rounded-full bg-emerald-500" />
                      Private AI
                    </span>
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                      All folders · Private
                    </span>
                  </button>

                  {/* Claude */}
                  <div
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs transition-colors",
                      effectiveActiveId === "claude-gate"
                        ? gateChoice === "private"
                          ? "border-emerald-600/35 bg-emerald-500/[0.06]"
                          : "border-indigo-500/45 bg-indigo-500/[0.07]"
                        : "border-black/[0.06] bg-white/75 dark:border-white/[0.07] dark:bg-[#111318]/75",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => scrollToCard("claude-gate")}
                      className="tap-transparent flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                    >
                      <span className="flex items-center gap-2 font-medium text-foreground">
                        <ClaudeLogo className="size-3.5 text-foreground/85" />
                        Claude
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">{claudeStatus}</span>
                    </button>
                    {(gateChoice === "folder" || gateChoice === "redacted") && (
                      <button
                        type="button"
                        onClick={() => setGateChoice("private")}
                        className="tap-transparent shrink-0 text-[11px] font-semibold text-indigo-700 underline underline-offset-2 hover:text-indigo-900 dark:text-indigo-300"
                      >
                        Revoke
                      </button>
                    )}
                  </div>

                  {/* Codex */}
                  <div
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs transition-colors",
                      effectiveActiveId === "codex-pr"
                        ? "border-indigo-500/45 bg-indigo-500/[0.07]"
                        : "border-black/[0.06] bg-white/75 dark:border-white/[0.07] dark:bg-[#111318]/75",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => scrollToCard("codex-pr")}
                      className="tap-transparent flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                    >
                      <span className="flex items-center gap-2 font-medium text-foreground">
                        <OpenAILogo className="size-3.5 text-foreground/85" />
                        Codex
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">{codexStatus}</span>
                    </button>
                    {!codexApproved && (
                      <button
                        type="button"
                        onClick={() => setCodexApproved(true)}
                        className="tap-transparent shrink-0 text-[11px] font-semibold text-indigo-700 underline underline-offset-2 hover:text-indigo-900 dark:text-indigo-300"
                      >
                        Close
                      </button>
                    )}
                  </div>

                  {/* Dynamically Onboarded External Agents */}
                  {onboardedAgents.map((agentId) => {
                    const agent = ONBOARDABLE_AGENTS[agentId];
                    const Logo = agent.Logo;
                    const isViewingAgent = effectiveActiveId === `onboarded-${agentId}`;
                    return (
                      <div
                        key={agentId}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs transition-colors",
                          isViewingAgent
                            ? "border-indigo-500/50 bg-indigo-500/[0.08]"
                            : "border-indigo-500/30 bg-white dark:bg-[#111318]",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => scrollToCard(`onboarded-${agentId}`)}
                          className="tap-transparent flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                        >
                          <span className="flex items-center gap-2 font-medium text-foreground">
                            <Logo className="size-3.5 text-indigo-700 dark:text-indigo-300" />
                            {agent.name}
                          </span>
                          <span className="truncate text-[11px] text-indigo-700 dark:text-indigo-300">
                            Market Notes only
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => revokeOnboardedAgent(agentId)}
                          className="tap-transparent shrink-0 text-[11px] font-semibold text-muted-foreground underline underline-offset-2 hover:text-foreground"
                        >
                          Revoke
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Section 3: Live Agent Onboarding Dock */}
            <div className="mt-4 border-t border-black/[0.07] pt-3.5 dark:border-white/[0.08]">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                  Onboard any agent
                </p>
                <span className="text-[11px] text-muted-foreground">1 folder at a time</span>
              </div>

              <div className="mt-2 flex flex-wrap gap-1.5">
                {(["grok", "gemini", "cursor"] as const).map((agentId) => {
                  const agent = ONBOARDABLE_AGENTS[agentId];
                  const Logo = agent.Logo;
                  const active = onboardedAgents.includes(agentId);
                  return (
                    <button
                      key={agentId}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleOnboardAgent(agentId)}
                      className={cn(
                        "tap-transparent inline-flex min-h-9 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition-all fine:min-h-8",
                        active
                          ? "border-indigo-500/45 bg-indigo-500/[0.09] text-indigo-700 dark:text-indigo-200"
                          : "border-black/[0.09] bg-white text-foreground hover:border-indigo-500/40 dark:border-white/[0.10] dark:bg-[#111318]",
                      )}
                    >
                      {active ? (
                        <XIcon aria-hidden className="size-3" />
                      ) : (
                        <PlusIcon aria-hidden className="size-3 text-muted-foreground" />
                      )}
                      <Logo className="size-3.5" />
                      <span>{agent.name}</span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 text-[11px] text-muted-foreground">
                Add an agent to share <span className="font-medium text-foreground">Market Notes</span> only — everything
                else stays hidden.
              </p>
            </div>
          </aside>

          {/* Right Stage (lg:col-span-8): Longer, Generous 7-Card Scrollable Feed */}
          <section aria-label="Demo feed" className="relative flex flex-col lg:col-span-8">
            {/* Fixed Agent Feed Title Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.07] bg-white px-5 py-3 sm:px-6 dark:border-white/[0.08] dark:bg-[#111318]">
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <h2 className="font-display text-[17px] font-medium tracking-[-0.015em] text-foreground">
                  Agent Feed
                </h2>
                <span className="text-xs text-muted-foreground">Private AI &amp; onboarded agents</span>
              </div>

              {activeCard && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
                    accessSummary.tone === "vault"
                      ? "border-emerald-600/25 bg-emerald-500/[0.06] text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300"
                      : accessSummary.tone === "external"
                        ? "border-indigo-500/30 bg-indigo-500/[0.07] text-indigo-700 dark:border-indigo-400/30 dark:text-indigo-200"
                        : "border-black/[0.09] bg-black/[0.03] text-muted-foreground dark:border-white/[0.1] dark:bg-white/[0.04]",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 rounded-full",
                      accessSummary.tone === "vault"
                        ? "bg-emerald-500"
                        : accessSummary.tone === "external"
                          ? "bg-indigo-500"
                          : "bg-muted-foreground",
                    )}
                  />
                  {accessSummary.headerLabel}
                </span>
              )}
            </div>

            <div className="relative flex-1">
              {/* Top & Bottom Scroll Edge Masks */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 z-10 h-4 bg-gradient-to-b from-white/80 to-transparent dark:from-[#111318]/80"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-7 bg-gradient-to-t from-white/95 to-transparent dark:from-[#111318]/95"
              />

              {/* Scrollable Feed Viewport */}
              <div
                ref={feedRef}
                onScroll={handleFeedScroll}
                className="h-[672px] space-y-4 overflow-y-auto scroll-smooth p-5 sm:p-6"
              >
                {/* Card 01: Private AI, Visual Pricing Tradeoffs */}
                {(feedFilter === "all" || feedFilter === "vault") && (
                  <article
                    data-feed-card="pricing"
                    onClick={() => setActiveCardId("pricing")}
                    className={feedCardClass("pricing", "vault")}
                  >
                    {renderActiveAccent("pricing", "vault")}
                    <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap">
                      <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-emerald-600/25 bg-emerald-500/[0.06] px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300">
                        <LockIcon aria-hidden className="size-3" />
                        Vault only · Private AI
                      </span>

                      <div
                        role="group"
                        aria-label="Choose how this card adapts"
                        className="inline-flex rounded-full border border-black/[0.08] bg-[#F3F2ED] p-0.5 dark:border-white/[0.09] dark:bg-[#111318]"
                      >
                        {(
                          [
                            { id: "tradeoffs", label: "Visual tradeoffs" },
                            { id: "brief", label: "Decision brief" },
                            { id: "quotes", label: "Source quotes" },
                          ] as const
                        ).map((tab) => {
                          const active = lens === tab.id;
                          return (
                            <button
                              key={tab.id}
                              type="button"
                              aria-pressed={active}
                              onClick={(e) => {
                                e.stopPropagation();
                                setLens(tab.id);
                                setActiveCardId("pricing");
                              }}
                              className={cn(
                                "tap-transparent inline-flex min-h-9 items-center whitespace-nowrap rounded-full px-2.5 text-[11px] font-semibold transition-all fine:min-h-7",
                                active
                                  ? "bg-white text-foreground shadow-sm dark:bg-[#1B1F2A]"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {tab.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Connected sources">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          inspectSource("call");
                        }}
                        className={cn(
                          "tap-transparent inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors fine:min-h-7",
                          lens === "quotes" && focusedSource === "call"
                            ? "border-indigo-500/45 bg-indigo-500/[0.08] text-indigo-700 dark:text-indigo-200"
                            : "border-black/[0.08] bg-[#F3F2ED]/80 text-muted-foreground hover:text-foreground dark:border-white/[0.08] dark:bg-[#111318]",
                        )}
                      >
                        <MicIcon aria-hidden className="size-3" />
                        Calls &amp; Voice · Partner call
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          inspectSource("model");
                        }}
                        className={cn(
                          "tap-transparent inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors fine:min-h-7",
                          lens === "quotes" && focusedSource === "model"
                            ? "border-indigo-500/45 bg-indigo-500/[0.08] text-indigo-700 dark:text-indigo-200"
                            : "border-black/[0.08] bg-[#F3F2ED]/80 text-muted-foreground hover:text-foreground dark:border-white/[0.08] dark:bg-[#111318]",
                        )}
                      >
                        <FileTextIcon aria-hidden className="size-3" />
                        Finance · Q3 Runway Model
                      </button>
                    </div>

                    <h3 className="mt-3 font-display text-xl font-medium tracking-tight text-foreground">
                      Enterprise tier adds 14% margin, but stretches sales cycles by 3 weeks.
                    </h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Private AI connected today&rsquo;s partner call with your runway model inside your database.
                    </p>

                    <div className="mt-4">
                      {lens === "tradeoffs" && (
                        <div className="grid gap-3 sm:grid-cols-2">
                          {PRICING_OPTIONS.map((option) => {
                            const active = pricingPick === option.label;
                            return (
                              <button
                                key={option.id}
                                type="button"
                                aria-pressed={active}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPricingPick(option.label);
                                  setActiveCardId("pricing");
                                }}
                                className={cn(
                                  "tap-transparent flex flex-col justify-between rounded-xl border p-3.5 text-left transition-all",
                                  active
                                    ? "border-indigo-500 bg-indigo-500/[0.06] ring-1 ring-indigo-500"
                                    : "border-black/[0.08] bg-[#FAF9F6] hover:border-black/[0.18] dark:border-white/[0.08] dark:bg-[#111318]",
                                )}
                              >
                                <div>
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-sm font-semibold text-foreground">{option.label}</span>
                                    {option.tag && (
                                      <span className="shrink-0 whitespace-nowrap rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-200">
                                        {option.tag}
                                      </span>
                                    )}
                                  </div>
                                  <p className="mt-1 text-xs text-muted-foreground">{option.summary}</p>
                                </div>

                                <div className="mt-3 space-y-2">
                                  {option.metrics.map((metric) => (
                                    <div key={metric.name}>
                                      <div className="flex items-center justify-between text-[11px]">
                                        <span className="text-muted-foreground">{metric.name}</span>
                                        <span className="font-mono font-semibold tabular-nums text-foreground">
                                          {metric.value}
                                        </span>
                                      </div>
                                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]">
                                        <div
                                          className={cn(
                                            "h-full rounded-full transition-all",
                                            metric.highlight
                                              ? "bg-indigo-600 dark:bg-indigo-400"
                                              : "bg-indigo-300 dark:bg-indigo-700",
                                          )}
                                          style={{ width: `${metric.fill}%` }}
                                        />
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {lens === "brief" && (
                        <div className="space-y-3 rounded-xl border border-black/[0.08] bg-[#FAF9F6] p-4 text-xs leading-relaxed dark:border-white/[0.08] dark:bg-[#111318]">
                          <ul className="space-y-1.5 text-foreground">
                            <li>
                              <span className="font-semibold">Margin upside:</span> Enterprise tier lifts gross margin
                              from 68% to 82% across annual contracts.
                            </li>
                            <li>
                              <span className="font-semibold">Cash buffer:</span> Q3 runway covers the extra 3-week
                              close cycle across 5 qualified pilot accounts.
                            </li>
                            <li>
                              <span className="font-semibold">Recommended:</span> Keep self-serve unchanged and run a
                              5-account pilot Monday.
                            </li>
                          </ul>
                          <div className="flex flex-wrap gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => setPricingPick("Pilot on 5 accounts")}
                              className="tap-transparent inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-indigo-500/35 bg-indigo-500/[0.08] px-3 text-xs font-semibold text-indigo-700 fine:min-h-8 dark:text-indigo-200"
                            >
                              <CheckIcon aria-hidden className="size-3.5" />
                              Pick: Pilot on 5 accounts
                            </button>
                            <button
                              type="button"
                              onClick={() => setPricingPick("Hold current pricing")}
                              className="tap-transparent inline-flex min-h-9 items-center rounded-lg border border-black/[0.10] bg-white px-3 text-xs font-medium text-foreground fine:min-h-8 dark:border-white/[0.10] dark:bg-[#151820]"
                            >
                              Hold current pricing
                            </button>
                          </div>
                        </div>
                      )}

                      {lens === "quotes" && (
                        <div className="space-y-2">
                          <div
                            className={cn(
                              "rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed text-foreground",
                              focusedSource === "call"
                                ? "border-indigo-500/45 bg-indigo-500/[0.06]"
                                : "border-black/[0.08] bg-[#FAF9F6] dark:border-white/[0.08] dark:bg-[#111318]",
                            )}
                          >
                            <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                              Partner call · Today:
                            </span>{" "}
                            &ldquo;Two enterprise teams will sign this quarter if procurement gets a 3-week security
                            review window.&rdquo;
                          </div>
                          <div
                            className={cn(
                              "rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed text-foreground",
                              focusedSource === "model"
                                ? "border-indigo-500/45 bg-indigo-500/[0.06]"
                                : "border-black/[0.08] bg-[#FAF9F6] dark:border-white/[0.08] dark:bg-[#111318]",
                            )}
                          >
                            <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                              Q3 Runway Model.xlsx:
                            </span>{" "}
                            &ldquo;Five enterprise pilots at +14% margin add 4.1 months of net runway.&rdquo;
                          </div>
                        </div>
                      )}

                      {pricingPick && (
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-600/25 bg-emerald-500/[0.06] px-3.5 py-2 text-xs">
                          <span className="flex items-center gap-2 font-medium text-foreground">
                            <CheckIcon aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                            Saved to Q3 Strategy: {pricingPick}
                          </span>
                          <button
                            type="button"
                            onClick={() => setPricingPick(null)}
                            className="tap-transparent font-semibold text-foreground underline underline-offset-4"
                          >
                            Undo
                          </button>
                        </div>
                      )}
                    </div>
                  </article>
                )}

                {/* Card 02: LifeOps Health & Sleep Recovery SVG Chart */}
                {(feedFilter === "all" || feedFilter === "vault" || feedFilter === "lifeops") && (
                  <article
                    data-feed-card="lifeops-health"
                    onClick={() => setActiveCardId("lifeops-health")}
                    className={feedCardClass("lifeops-health", "vault")}
                  >
                    {renderActiveAccent("lifeops-health", "vault")}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-600/25 bg-emerald-500/[0.06] px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300">
                        <LockIcon aria-hidden className="size-3" />
                        Vault only · LifeOps
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 text-[11px] font-medium text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                        <HeartPulseIcon aria-hidden className="size-3 text-muted-foreground" />
                        Health &amp; Sleep · Readiness 68%
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                      Recovery dipped 18% after two late flights. Shift Thursday deep work to morning.
                    </h3>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Wearable ring and flight calendar stayed inside{" "}
                      <span className="font-medium text-foreground">Health &amp; Sleep</span>.
                      Zero cloud health sync required.
                    </p>

                    {/* 7-Day Recovery SVG Bar Chart + Telemetry */}
                    <div className="mt-3.5 grid gap-3 rounded-xl border border-black/[0.07] bg-[#FAF9F6] p-3.5 sm:grid-cols-12 dark:border-white/[0.08] dark:bg-[#111318]">
                      <div className="sm:col-span-7">
                        <svg
                          viewBox="0 0 280 78"
                          role="img"
                          aria-label="7-day readiness score falling from 86 on Saturday to 68 on Friday."
                          className="h-auto w-full text-foreground"
                        >
                          <line
                            x1="0"
                            y1="26"
                            x2="280"
                            y2="26"
                            stroke="currentColor"
                            strokeOpacity="0.10"
                            strokeDasharray="3 3"
                          />
                          {RECOVERY_DAYS.map((item, idx) => {
                            const barHeight = Math.round((item.score / 100) * 48);
                            const x = 10 + idx * 38;
                            const y = 56 - barHeight;
                            return (
                              <g key={item.day}>
                                <rect
                                  x={x}
                                  y={y}
                                  width="22"
                                  height={barHeight}
                                  rx="5"
                                  className={
                                    item.dipped
                                      ? "fill-indigo-600 dark:fill-indigo-400"
                                      : "fill-indigo-300/75 dark:fill-indigo-800/80"
                                  }
                                />
                                <text
                                  x={x + 11}
                                  y={72}
                                  textAnchor="middle"
                                  fill="currentColor"
                                  fillOpacity="0.58"
                                  fontSize="9.5"
                                  fontFamily="inherit"
                                >
                                  {item.day}
                                </text>
                              </g>
                            );
                          })}
                        </svg>
                      </div>

                      <div className="grid grid-cols-3 gap-2 sm:col-span-5 sm:grid-cols-1 sm:gap-1.5">
                        {[
                          { label: "Avg sleep", value: "6h 12m" },
                          { label: "Overnight HRV", value: "54ms" },
                          { label: "7-day trend", value: "-18%" },
                        ].map((stat) => (
                          <div
                            key={stat.label}
                            className="flex items-center justify-between rounded-lg border border-black/[0.06] bg-white px-2.5 py-1.5 dark:border-white/[0.07] dark:bg-[#151820]"
                          >
                            <span className="text-[11px] text-muted-foreground">{stat.label}</span>
                            <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                              {stat.value}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      {[
                        "Protect 9-11 AM focus block",
                        "Move workout to 4:30 PM",
                      ].map((action) => {
                        const active = healthActions.includes(action);
                        return (
                          <button
                            key={action}
                            type="button"
                            aria-pressed={active}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleListItem(action, setHealthActions, "lifeops-health");
                            }}
                            className={cn(
                              "tap-transparent inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors fine:min-h-8",
                              active
                                ? "border-emerald-600/35 bg-emerald-500/[0.08] font-semibold text-emerald-700 dark:text-emerald-300"
                                : "border-indigo-500/30 bg-indigo-500/[0.06] text-indigo-700 hover:bg-indigo-500/[0.12] dark:text-indigo-200",
                            )}
                          >
                            <CheckIcon aria-hidden className="size-3.5" />
                            <span>{action}</span>
                          </button>
                        );
                      })}
                    </div>
                  </article>
                )}

                {/* Card 03: Claude At the Gate, 1-Folder Request */}
                {(feedFilter === "all" || feedFilter === "external") && (
                  <article
                    data-feed-card="claude-gate"
                    onClick={() => setActiveCardId("claude-gate")}
                    className={feedCardClass(
                      "claude-gate",
                      gateChoice === "private" ? "vault" : "external",
                    )}
                  >
                    {renderActiveAccent(
                      "claude-gate",
                      gateChoice === "private" ? "vault" : "external",
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-500/30 bg-indigo-500/[0.07] px-2.5 py-1 text-[11px] font-semibold text-indigo-700 dark:border-indigo-400/30 dark:text-indigo-200">
                        <ClaudeLogo className="size-3.5" />
                        Onboarded agent · Claude
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 text-[11px] font-medium text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                        <FolderIcon aria-hidden className="size-3 text-muted-foreground" />
                        Q3 Strategy
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                      Claude asked for Q3 Strategy to finish the board deck.
                    </h3>

                    <p className="mt-2 rounded-xl border border-indigo-500/20 bg-indigo-500/[0.04] px-3.5 py-2 text-xs text-muted-foreground">
                      <span className="font-semibold text-foreground">Private AI check:</span> 2 sensitive financial
                      sheets live inside this folder.
                    </p>

                    <div
                      role="radiogroup"
                      aria-label="Respond to Claude folder request"
                      className="mt-3 grid gap-2 sm:grid-cols-3"
                    >
                      {(
                        [
                          { id: "redacted", label: "Share redacted brief", hint: "Sheets stay inside" },
                          { id: "private", label: "Run with Private AI", hint: "Zero outside access" },
                          { id: "folder", label: "Grant 1h folder access", hint: "Q3 Strategy only" },
                        ] as const
                      ).map((choice) => {
                        const picked = gateChoice === choice.id;
                        return (
                          <button
                            key={choice.id}
                            type="button"
                            role="radio"
                            aria-checked={picked}
                            onClick={(e) => {
                              e.stopPropagation();
                              setGateChoice(choice.id);
                              setActiveCardId("claude-gate");
                            }}
                            className={cn(
                              "tap-transparent flex min-h-11 flex-col justify-between rounded-xl border px-3 py-2.5 text-left transition-all",
                              picked
                                ? "border-indigo-500 bg-indigo-500/[0.08] ring-1 ring-indigo-500"
                                : "border-black/[0.08] bg-[#FAF9F6] hover:border-black/[0.18] dark:border-white/[0.08] dark:bg-[#111318]",
                            )}
                          >
                            <span className="text-xs font-semibold text-foreground">{choice.label}</span>
                            <span className="mt-0.5 text-[11px] text-muted-foreground">{choice.hint}</span>
                          </button>
                        );
                      })}
                    </div>

                    {gateChoice !== "pending" && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-600/25 bg-emerald-500/[0.06] px-3.5 py-2 text-xs">
                        <span className="flex items-center gap-2 font-medium text-foreground">
                          <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          {gateChoice === "redacted" &&
                            "Sent redacted summary to Claude. Both financial sheets stayed inside your database."}
                          {gateChoice === "private" &&
                            "Completed inside your vault with Private AI. Zero outside access open."}
                          {gateChoice === "folder" &&
                            "Granted 1h access to Q3 Strategy alone. Other folders remain hidden."}
                        </span>
                        <button
                          type="button"
                          onClick={() => setGateChoice("pending")}
                          className="tap-transparent font-medium text-foreground underline underline-offset-4"
                        >
                          Reset
                        </button>
                      </div>
                    )}
                  </article>
                )}

                {/* Card 04: LifeOps Family Travel Timeline & Trip Budget */}
                {(feedFilter === "all" || feedFilter === "vault" || feedFilter === "lifeops") && (
                  <article
                    data-feed-card="lifeops-travel"
                    onClick={() => setActiveCardId("lifeops-travel")}
                    className={feedCardClass("lifeops-travel", "vault")}
                  >
                    {renderActiveAccent("lifeops-travel", "vault")}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-600/25 bg-emerald-500/[0.06] px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300">
                        <LockIcon aria-hidden className="size-3" />
                        Vault only · LifeOps
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 text-[11px] font-medium text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                        <PlaneIcon aria-hidden className="size-3 text-muted-foreground" />
                        Life &amp; Family · 9 days out
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                      Kyoto family trip is 9 days out. Two items still need confirmation.
                    </h3>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Assembled from confirmation emails and receipts inside{" "}
                      <span className="font-medium text-foreground">Life &amp; Family</span>{" "}
                      and <span className="font-medium text-foreground">Finance</span>.
                    </p>

                    {/* 3-Stop Horizontal Itinerary Timeline */}
                    <div className="mt-3.5 rounded-xl border border-black/[0.07] bg-[#FAF9F6] p-3.5 dark:border-white/[0.08] dark:bg-[#111318]">
                      <div className="grid gap-3 sm:grid-cols-3">
                        {TRAVEL_STOPS.map((stop, idx) => (
                          <div key={stop.date} className="relative flex items-start gap-2.5 sm:block">
                            <div className="flex items-center gap-2">
                              <span
                                aria-hidden
                                className={cn(
                                  "size-2.5 shrink-0 rounded-full",
                                  idx === 2 ? "bg-indigo-600 dark:bg-indigo-400" : "bg-emerald-600 dark:bg-emerald-400",
                                )}
                              />
                              <span className="font-mono text-[11px] font-medium text-muted-foreground">
                                {stop.date}
                              </span>
                            </div>
                            <p className="mt-1 text-xs font-semibold text-foreground">{stop.title}</p>
                            <p className="text-[11px] text-muted-foreground">{stop.status}</p>
                          </div>
                        ))}
                      </div>

                      {/* Trip Budget Bar */}
                      <div className="mt-3.5 border-t border-black/[0.06] pt-3 dark:border-white/[0.07]">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-muted-foreground">Trip budget booked</span>
                          <span className="font-mono font-semibold tabular-nums text-foreground">
                            $4,120 / $5,000 (82%)
                          </span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]">
                          <div className="h-full w-[82%] rounded-full bg-indigo-600 dark:bg-indigo-400" />
                        </div>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      {[
                        "Confirm Shinkansen seats",
                        "Share itinerary card with partner (hide card numbers)",
                      ].map((action) => {
                        const active = travelActions.includes(action);
                        return (
                          <button
                            key={action}
                            type="button"
                            aria-pressed={active}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleListItem(action, setTravelActions, "lifeops-travel");
                            }}
                            className={cn(
                              "tap-transparent inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors fine:min-h-8",
                              active
                                ? "border-emerald-600/35 bg-emerald-500/[0.08] font-semibold text-emerald-700 dark:text-emerald-300"
                                : "border-indigo-500/30 bg-indigo-500/[0.06] text-indigo-700 hover:bg-indigo-500/[0.12] dark:text-indigo-200",
                            )}
                          >
                            <CheckIcon aria-hidden className="size-3.5" />
                            <span>{action}</span>
                          </button>
                        );
                      })}
                    </div>
                  </article>
                )}

                {/* Card 05: Codex Onboarded PR Delivery, Visual Benchmark & Diff */}
                {(feedFilter === "all" || feedFilter === "external") && (
                  <article
                    data-feed-card="codex-pr"
                    onClick={() => setActiveCardId("codex-pr")}
                    className={feedCardClass("codex-pr", "external")}
                  >
                    {renderActiveAccent("codex-pr", "external")}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-500/30 bg-indigo-500/[0.07] px-2.5 py-1 text-[11px] font-semibold text-indigo-700 dark:border-indigo-400/30 dark:text-indigo-200">
                        <OpenAILogo className="size-3.5" />
                        Onboarded agent · Codex
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 text-[11px] font-medium text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                        <Code2Icon aria-hidden className="size-3 text-muted-foreground" />
                        Code &amp; Repos · PR #418
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                      Checkout latency dropped 42% in PR #418.
                    </h3>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Codex worked strictly inside <span className="font-medium text-foreground">Code &amp; Repos</span> with
                      zero access to calls, health, or financials.
                    </p>

                    <div className="mt-3.5 grid gap-3 rounded-xl border border-black/[0.07] bg-[#FAF9F6] p-3.5 sm:grid-cols-2 dark:border-white/[0.08] dark:bg-[#111318]">
                      <div>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-muted-foreground">Before</span>
                          <span className="font-mono font-semibold tabular-nums text-foreground">310ms</span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.08]">
                          <div className="h-full w-full rounded-full bg-zinc-400 dark:bg-zinc-600" />
                        </div>
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-muted-foreground">PR #418</span>
                          <span className="font-mono font-semibold tabular-nums text-indigo-700 dark:text-indigo-300">
                            180ms (-42%)
                          </span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.08]">
                          <div className="h-full w-[58%] rounded-full bg-indigo-600 dark:bg-indigo-400" />
                        </div>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                        <span className="rounded-md border border-black/[0.07] bg-[#FAF9F6] px-2 py-0.5 dark:border-white/[0.08] dark:bg-[#111318]">
                          14 tests passed
                        </span>
                        <span className="rounded-md border border-black/[0.07] bg-[#FAF9F6] px-2 py-0.5 dark:border-white/[0.08] dark:bg-[#111318]">
                          0 vault secrets read
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDiffOpen((p) => !p);
                            setActiveCardId("codex-pr");
                          }}
                          className="tap-transparent inline-flex min-h-9 items-center rounded-lg border border-black/[0.09] bg-[#FAF9F6] px-3 text-xs font-medium text-foreground hover:bg-black/[0.03] fine:min-h-8 dark:border-white/[0.09] dark:bg-[#111318]"
                        >
                          {diffOpen ? "Hide diff" : "Inspect diff"}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCodexApproved((p) => !p);
                            setActiveCardId("codex-pr");
                          }}
                          className={cn(
                            "tap-transparent inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors fine:min-h-8",
                            codexApproved
                              ? "border-emerald-600/30 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300"
                              : "border-indigo-500/35 bg-indigo-500/[0.08] text-indigo-700 hover:bg-indigo-500/[0.14] dark:text-indigo-200",
                          )}
                        >
                          <CheckIcon aria-hidden className="size-3.5" />
                          {codexApproved ? "Merged & access closed" : "Approve & close folder"}
                        </button>
                      </div>
                    </div>

                    {diffOpen && (
                      <pre className="mt-3 overflow-x-auto rounded-xl border border-black/[0.08] bg-[#FAF9F6] p-3 font-mono text-[11px] leading-relaxed text-foreground dark:border-white/[0.08] dark:bg-[#0D0F14]">
                        {CODEX_DIFF.join("\n")}
                      </pre>
                    )}
                  </article>
                )}

                {/* Card 06: LifeOps Personal Renewal Audit */}
                {(feedFilter === "all" || feedFilter === "vault" || feedFilter === "lifeops") && (
                  <article
                    data-feed-card="lifeops-renewals"
                    onClick={() => setActiveCardId("lifeops-renewals")}
                    className={feedCardClass("lifeops-renewals", "vault")}
                  >
                    {renderActiveAccent("lifeops-renewals", "vault")}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-600/25 bg-emerald-500/[0.06] px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300">
                        <LockIcon aria-hidden className="size-3" />
                        Vault only · LifeOps
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                        <CreditCardIcon aria-hidden className="size-3 text-muted-foreground" />
                        Finance · ${renewalsTotal}/yr
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                      3 annual renewals hit next week ($640). One tool has been idle for 90 days.
                    </h3>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Analyzed locally from your exported card statement. No third-party bank sync needed.
                    </p>

                    {/* Segmented Renewal Breakdown */}
                    <div className="mt-3.5 rounded-xl border border-black/[0.07] bg-[#FAF9F6] p-3.5 dark:border-white/[0.08] dark:bg-[#111318]">
                      <div className="flex h-2 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]">
                        <div className="h-full bg-zinc-400 dark:bg-zinc-600" style={{ width: "19%" }} />
                        <div className="h-full bg-indigo-400 dark:bg-indigo-700" style={{ width: "56%" }} />
                        <div
                          className={cn(
                            "h-full transition-opacity",
                            cancelIdleRenewal ? "bg-indigo-600/25" : "bg-indigo-600 dark:bg-indigo-400",
                          )}
                          style={{ width: "25%" }}
                        />
                      </div>

                      <div className="mt-3 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-foreground">Cloud Backup</span>
                          <span className="font-mono text-muted-foreground">$120/yr · Active</span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-foreground">Design Suite</span>
                          <span className="font-mono text-muted-foreground">$360/yr · Active</span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-500/25 bg-indigo-500/[0.05] px-2.5 py-2">
                          <div>
                            <span
                              className={cn(
                                "font-semibold text-foreground",
                                cancelIdleRenewal && "line-through opacity-65",
                              )}
                            >
                              Legacy Analytics
                            </span>
                            <span className="ml-2 font-mono text-[11px] text-indigo-700 dark:text-indigo-300">
                              $160/yr · 0 opens in 90d
                            </span>
                          </div>
                          <button
                            type="button"
                            aria-pressed={cancelIdleRenewal}
                            onClick={(e) => {
                              e.stopPropagation();
                              setCancelIdleRenewal((p) => !p);
                              setActiveCardId("lifeops-renewals");
                            }}
                            className={cn(
                              "tap-transparent inline-flex min-h-8 items-center gap-1 rounded-md border px-2.5 text-[11px] font-semibold transition-colors fine:min-h-7",
                              cancelIdleRenewal
                                ? "border-emerald-600/30 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300"
                                : "border-indigo-500/35 bg-white text-indigo-700 hover:bg-indigo-500/[0.08] dark:bg-[#151820] dark:text-indigo-200",
                            )}
                          >
                            <CheckIcon aria-hidden className="size-3" />
                            {cancelIdleRenewal ? "Flagged (-$160)" : "Flag to cancel (-$160)"}
                          </button>
                        </div>
                      </div>
                    </div>
                  </article>
                )}

                {/* Card 07: Private AI Local Voice Note -> Action Checklist */}
                {(feedFilter === "all" || feedFilter === "vault") && (
                  <article
                    data-feed-card="voice-note"
                    onClick={() => setActiveCardId("voice-note")}
                    className={feedCardClass("voice-note", "vault")}
                  >
                    {renderActiveAccent("voice-note", "vault")}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-600/25 bg-emerald-500/[0.06] px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300">
                        <LockIcon aria-hidden className="size-3" />
                        Vault only · Private AI
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                        <MicIcon aria-hidden className="size-3 text-muted-foreground" />
                        Voice note · 1m 18s
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                      Morning voice note distilled into 3 next moves.
                    </h3>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-black/[0.07] bg-[#FAF9F6] px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-[#111318]">
                      <div className="flex items-center gap-1" aria-hidden="true">
                        {WAVEFORM_BARS.map((height, idx) => (
                          <span
                            key={idx}
                            className="w-1 rounded-full bg-indigo-500/65 dark:bg-indigo-400/65"
                            style={{ height: `${Math.round(height * 0.55)}px` }}
                          />
                        ))}
                      </div>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        Transcribed on Mac · Never uploaded
                      </span>
                    </div>

                    <div className="mt-3 space-y-1.5">
                      {VOICE_NEXT_MOVES.map((move) => {
                        const checked = checkedVoiceMoves.includes(move);
                        return (
                          <button
                            key={move}
                            type="button"
                            aria-pressed={checked}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleListItem(move, setCheckedVoiceMoves, "voice-note");
                            }}
                            className={cn(
                              "tap-transparent flex min-h-10 w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-xs transition-colors fine:min-h-8",
                              checked
                                ? "border-emerald-600/30 bg-emerald-500/[0.06] text-muted-foreground line-through"
                                : "border-black/[0.07] bg-[#FAF9F6] text-foreground hover:border-black/[0.16] dark:border-white/[0.08] dark:bg-[#111318]",
                            )}
                          >
                            <span
                              aria-hidden
                              className={cn(
                                "flex size-4 shrink-0 items-center justify-center rounded border",
                                checked
                                  ? "border-emerald-600 bg-emerald-600 text-white"
                                  : "border-black/[0.22] dark:border-white/[0.25]",
                              )}
                            >
                              {checked && <CheckIcon className="size-3" />}
                            </span>
                            <span>{move}</span>
                          </button>
                        );
                      })}
                    </div>
                  </article>
                )}

                {/* Dynamic Onboarded Agent Cards (Grok / Gemini / Cursor) */}
                {(feedFilter === "all" || feedFilter === "external") &&
                  onboardedAgents.map((agentId) => {
                    const agent = ONBOARDABLE_AGENTS[agentId];
                    const Logo = agent.Logo;
                    const cardId = `onboarded-${agentId}`;
                    const isSaved = savedAgents.includes(agentId);
                    return (
                      <article
                        key={cardId}
                        data-feed-card={cardId}
                        onClick={() => setActiveCardId(cardId)}
                        className={feedCardClass(cardId, "external")}
                      >
                        {renderActiveAccent(cardId, "external")}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-500/35 bg-indigo-500/[0.09] px-2.5 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-200">
                            <Logo className="size-3.5" />
                            Just onboarded · {agent.name}
                          </span>
                          <span className="rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 text-[11px] font-medium text-foreground dark:border-white/[0.09] dark:bg-[#111318]">
                            Market Notes only
                          </span>
                        </div>

                        <h3 className="mt-3 font-display text-lg font-medium tracking-tight text-foreground sm:text-xl">
                          {agent.headline}
                        </h3>
                        <p className="mt-1 text-xs text-muted-foreground">{agent.summary}</p>

                        <div className="mt-3 grid gap-2 sm:grid-cols-3">
                          {agent.bullets.map((item) => (
                            <div
                              key={item.label}
                              className="rounded-xl border border-black/[0.07] bg-[#FAF9F6] px-3 py-2 dark:border-white/[0.08] dark:bg-[#111318]"
                            >
                              <p className="text-[11px] text-muted-foreground">{item.label}</p>
                              <p className="mt-0.5 font-mono text-xs font-semibold text-foreground">{item.value}</p>
                            </div>
                          ))}
                        </div>

                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSavedAgents((prev) =>
                                prev.includes(agentId) ? prev : [...prev, agentId],
                              );
                            }}
                            className={cn(
                              "tap-transparent inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors fine:min-h-8",
                              isSaved
                                ? "border-emerald-600/30 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300"
                                : "border-indigo-500/35 bg-indigo-500/[0.08] text-indigo-700 hover:bg-indigo-500/[0.14] dark:text-indigo-200",
                            )}
                          >
                            <CheckIcon aria-hidden className="size-3.5" />
                            {isSaved ? "Saved to Q3 Strategy" : "Save to Q3 Strategy"}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              revokeOnboardedAgent(agentId);
                            }}
                            className="tap-transparent inline-flex min-h-9 items-center rounded-lg border border-black/[0.09] bg-[#FAF9F6] px-3 text-xs font-medium text-foreground hover:bg-black/[0.04] fine:min-h-8 dark:border-white/[0.09] dark:bg-[#111318]"
                          >
                            Revoke access
                          </button>
                        </div>
                      </article>
                    );
                  })}
              </div>
            </div>

            {/* Persistent Scroll Cue Footer */}
            <div className="mt-auto flex items-center justify-between gap-2 border-t border-black/[0.07] bg-[#F3F2ED]/65 px-5 py-2.5 text-[11px] text-muted-foreground dark:border-white/[0.08] dark:bg-[#14171F]">
              <span className="font-mono tabular-nums">
                Scroll feed or use ↑ ↓ · Card {String(activeIndex + 1).padStart(2, "0")} of{" "}
                {String(visibleCards.length).padStart(2, "0")}
              </span>
              {activeIndex < visibleCards.length - 1 ? (
                <button
                  type="button"
                  onClick={() => stepCard(1)}
                  className="tap-transparent font-medium text-indigo-700 hover:underline dark:text-indigo-300"
                >
                  Next card ↓
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => scrollToCard(visibleCards[0]?.id ?? "pricing")}
                  className="tap-transparent font-medium text-indigo-700 hover:underline dark:text-indigo-300"
                >
                  Back to top ↑
                </button>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Act B: Unified Swiss Editorial Architecture Comparison (Matching Light & Dark DNA) */}
      <div className="mt-16 grid gap-6 lg:grid-cols-2">
        {/* Left Panel: The Old Way */}
        <div className="flex flex-col justify-between rounded-[24px] border border-black/[0.08] bg-[#F3F2ED] p-7 sm:p-9 dark:border-white/[0.09] dark:bg-[#14171F]">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
              The old way
            </p>
            <h2 className="mt-2 font-display text-2xl font-normal tracking-tight text-foreground sm:text-3xl">
              Scattered memory. All-or-nothing access.
            </h2>

            <svg
              viewBox="0 0 440 160"
              role="img"
              aria-label="Four separated boxes showing Rented AI Chats, Meeting Bots, Broad Cloud Drives, and Walls of Text divided by fracture lines."
              className="mt-6 h-auto w-full text-foreground"
            >
              <line
                x1="220"
                y1="8"
                x2="220"
                y2="152"
                stroke="currentColor"
                strokeOpacity="0.16"
                strokeWidth="1.25"
                strokeDasharray="4 5"
              />
              <line
                x1="8"
                y1="80"
                x2="432"
                y2="80"
                stroke="currentColor"
                strokeOpacity="0.16"
                strokeWidth="1.25"
                strokeDasharray="4 5"
              />

              <g>
                <rect
                  x="12"
                  y="14"
                  width="196"
                  height="56"
                  rx="12"
                  fill="currentColor"
                  fillOpacity="0.03"
                  stroke="currentColor"
                  strokeOpacity="0.14"
                />
                <text x="26" y="38" fill="currentColor" fontSize="13" fontWeight="600" fontFamily="inherit">
                  Rented AI Chats
                </text>
                <text x="26" y="55" fill="currentColor" fillOpacity="0.58" fontSize="10" fontFamily="inherit">
                  History kept on their servers
                </text>
              </g>

              <g>
                <rect
                  x="232"
                  y="14"
                  width="196"
                  height="56"
                  rx="12"
                  fill="currentColor"
                  fillOpacity="0.03"
                  stroke="currentColor"
                  strokeOpacity="0.14"
                />
                <text x="246" y="38" fill="currentColor" fontSize="13" fontWeight="600" fontFamily="inherit">
                  Meeting Bots
                </text>
                <text x="246" y="55" fill="currentColor" fillOpacity="0.58" fontSize="10" fontFamily="inherit">
                  Calls sent to vendor servers
                </text>
              </g>

              <g>
                <rect
                  x="12"
                  y="90"
                  width="196"
                  height="56"
                  rx="12"
                  fill="currentColor"
                  fillOpacity="0.03"
                  stroke="currentColor"
                  strokeOpacity="0.14"
                />
                <text x="26" y="114" fill="currentColor" fontSize="13" fontWeight="600" fontFamily="inherit">
                  Broad Cloud Drives
                </text>
                <text x="26" y="131" fill="currentColor" fillOpacity="0.58" fontSize="10" fontFamily="inherit">
                  Too much shared at once
                </text>
              </g>

              <g>
                <rect
                  x="232"
                  y="90"
                  width="196"
                  height="56"
                  rx="12"
                  fill="currentColor"
                  fillOpacity="0.03"
                  stroke="currentColor"
                  strokeOpacity="0.14"
                />
                <text x="246" y="114" fill="currentColor" fontSize="13" fontWeight="600" fontFamily="inherit">
                  Walls of Text
                </text>
                <text x="246" y="131" fill="currentColor" fillOpacity="0.58" fontSize="10" fontFamily="inherit">
                  Transcripts built for machines
                </text>
              </g>
            </svg>
          </div>

          <p className="mt-6 text-sm leading-relaxed text-muted-foreground">
            Your context is split across apps you do not control, burying you in chat tabs and dense text while forcing
            you to trust every vendor with everything.
          </p>
        </div>

        {/* Right Panel: Inside TinyCloud One (Same Paper/Graphite Surface + Cobalt Architecture) */}
        <div className="flex flex-col justify-between rounded-[24px] border border-indigo-500/30 bg-white p-7 shadow-[0_20px_50px_-28px_rgba(79,70,229,0.16)] sm:p-9 dark:border-indigo-400/25 dark:bg-[#121521]">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-indigo-700 dark:text-indigo-300">
              Inside TinyCloud One
            </p>
            <h2 className="mt-2 font-display text-2xl font-normal tracking-tight text-foreground sm:text-3xl">
              One private database. Any agent on your terms.
            </h2>

            {/* Swiss Architectural Flow SVG reflecting Work & LifeOps */}
            <svg
              viewBox="0 0 440 160"
              role="img"
              aria-label="Calls, Finance, Health and Life, and Code flow into Your Database under private keys, branching into Private AI and Any Agent, and meeting in one Living Feed."
              className="mt-6 h-auto w-full text-foreground"
            >
              <defs>
                <radialGradient id={`${uid}-db-wash`} cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#6366F1" stopOpacity="0.14" />
                  <stop offset="100%" stopColor="#6366F1" stopOpacity="0" />
                </radialGradient>
              </defs>

              <circle cx="163" cy="80" r="62" fill={`url(#${uid}-db-wash)`} />

              {/* Left Inputs -> Database */}
              {[
                { label: "Calls", y: 24, d: "M 80 24 C 98 24, 102 58, 118 66" },
                { label: "Finance", y: 61, d: "M 80 61 C 98 61, 102 72, 118 75" },
                { label: "Health & Life", y: 99, d: "M 80 99 C 98 99, 102 88, 118 85" },
                { label: "Code & Docs", y: 136, d: "M 80 136 C 98 136, 102 102, 118 94" },
              ].map((item, idx) => (
                <g key={item.label}>
                  <path
                    d={item.d}
                    fill="none"
                    className="stroke-indigo-500/35 dark:stroke-indigo-400/40"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  />
                  {idx % 2 === 0 && (
                    <circle r="2" className="fill-indigo-600 motion-reduce:hidden dark:fill-indigo-400">
                      <animateMotion path={item.d} dur="2.6s" repeatCount="indefinite" />
                    </circle>
                  )}
                  <text
                    x="74"
                    y={item.y + 4}
                    textAnchor="end"
                    fill="currentColor"
                    fillOpacity="0.72"
                    fontSize="10"
                    fontWeight="500"
                    fontFamily="inherit"
                  >
                    {item.label}
                  </text>
                  <circle cx="80" cy={item.y} r="2.6" className="fill-indigo-600 dark:fill-indigo-400" />
                </g>
              ))}

              {/* Core Database Node */}
              <rect
                x="118"
                y="46"
                width="90"
                height="68"
                rx="14"
                className="fill-[#FAF9F6] stroke-indigo-500/45 dark:fill-[#171B2A] dark:stroke-indigo-400/45"
                strokeWidth="1.35"
              />
              <text x="163" y="75" textAnchor="middle" fill="currentColor" fontSize="11.5" fontWeight="600" fontFamily="inherit">
                Your Database
              </text>
              <text
                x="163"
                y="92"
                textAnchor="middle"
                className="fill-indigo-700 dark:fill-indigo-300"
                fontSize="10"
                fontWeight="500"
                fontFamily="inherit"
              >
                Private keys
              </text>

              {/* Branch Top: Private AI */}
              <path
                d="M 208 66 C 228 66, 230 42, 248 42"
                fill="none"
                className="stroke-emerald-600/55 dark:stroke-emerald-400/55"
                strokeWidth="1.5"
              />
              <rect
                x="248"
                y="20"
                width="88"
                height="44"
                rx="11"
                className="fill-emerald-500/[0.07] stroke-emerald-600/35 dark:stroke-emerald-400/35"
              />
              <text x="292" y="39" textAnchor="middle" fill="currentColor" fontSize="11" fontWeight="600" fontFamily="inherit">
                Private AI
              </text>
              <text
                x="292"
                y="54"
                textAnchor="middle"
                className="fill-emerald-700 dark:fill-emerald-300"
                fontSize="9.5"
                fontFamily="inherit"
              >
                Full vault · TDX
              </text>

              {/* Branch Bottom: Any Onboarded Agent */}
              <path
                d="M 208 94 C 228 94, 230 118, 248 118"
                fill="none"
                className="stroke-indigo-600/55 dark:stroke-indigo-400/55"
                strokeWidth="1.5"
              />
              <rect
                x="248"
                y="96"
                width="88"
                height="44"
                rx="11"
                className="fill-indigo-500/[0.07] stroke-indigo-500/40 dark:stroke-indigo-400/40"
              />
              <text x="292" y="115" textAnchor="middle" fill="currentColor" fontSize="11" fontWeight="600" fontFamily="inherit">
                Any Agent
              </text>
              <text
                x="292"
                y="130"
                textAnchor="middle"
                className="fill-indigo-700 dark:fill-indigo-300"
                fontSize="9.5"
                fontFamily="inherit"
              >
                {activeExternalCount} active · 1 folder
              </text>

              {/* Converge -> Scrollable Feed */}
              <path
                d="M 336 42 C 352 42, 354 68, 366 72"
                fill="none"
                className="stroke-emerald-600/50 dark:stroke-emerald-400/50"
                strokeWidth="1.35"
              />
              <path
                d="M 336 118 C 352 118, 354 92, 366 88"
                fill="none"
                className="stroke-indigo-600/50 dark:stroke-indigo-400/50"
                strokeWidth="1.35"
              />
              <rect
                x="366"
                y="52"
                width="66"
                height="56"
                rx="12"
                className="fill-[#FAF9F6] stroke-indigo-500/45 dark:fill-[#171B2A] dark:stroke-indigo-400/45"
                strokeWidth="1.35"
              />
              <text x="399" y="77" textAnchor="middle" fill="currentColor" fontSize="11" fontWeight="600" fontFamily="inherit">
                Living
              </text>
              <text x="399" y="92" textAnchor="middle" fill="currentColor" fontSize="11" fontWeight="600" fontFamily="inherit">
                Feed
              </text>
            </svg>
          </div>

          <p className="mt-6 text-sm leading-relaxed text-muted-foreground">
            Keep your work and personal life in one encrypted space only you control. Private AI works across all of it,
            any external agent gets one folder when you choose, and every result streams into one scrollable Feed.
          </p>
        </div>
      </div>
    </>
  );
}
