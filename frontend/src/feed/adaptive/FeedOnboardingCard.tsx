import { useState } from "react";
import { CheckIcon, XIcon } from "lucide-react";
import {
  ClaudeLogo,
  CursorLogo,
  GrokLogo,
  McpLogo,
  OpenAILogo,
} from "@/home/ProviderLogos";
import { PrivateCloudCharacter } from "@/home/PrivateCloudCharacter";
import { cn } from "@/lib/utils";
import { focusRing } from "../cardKit";
import "../blocks/tokens.css";

export interface StarterRoutine {
  id: string;
  title: string;
  detail: string;
  defaultOn: boolean;
  prompt: string;
}

export const STARTER_ROUTINES: readonly StarterRoutine[] = [
  {
    id: "summarize-calls",
    title: "Summarize my calls & voice notes",
    detail: "Turn local recordings into clear takeaways and next steps in my Feed.",
    defaultOn: true,
    prompt: "Summarize my latest recorded calls and voice notes into takeaways and clear next steps.",
  },
  {
    id: "morning-brief",
    title: "Morning brief & top decisions",
    detail: "Start each day with what actually needs my input across work and life.",
    defaultOn: true,
    prompt: "Give me a concise morning brief covering today's schedule, open decisions, and life logistics.",
  },
  {
    id: "meeting-prep",
    title: "Prep me before meetings",
    detail: "Surface notes from past conversations with the same people before I join.",
    defaultOn: false,
    prompt: "Before any scheduled call, surface key context from my past notes and recordings with attendees.",
  },
  {
    id: "quiet-evenings",
    title: "Keep evenings calm",
    detail: "Hold non-urgent work updates after hours until tomorrow morning.",
    defaultOn: false,
    prompt: "Hold non-urgent work updates during evening hours and surface them cleanly in the morning.",
  },
] as const;

export interface FeedOnboardingCardProps {
  /** Number of updates currently arriving without a starter routine active yet. */
  cardCount?: number;
  onStartAgentOnboarding: () => void;
  onUsePrivateAgent: () => void;
  onDismiss: () => void;
  onActivateRoutines?: (routineIds: string[]) => void;
}

/**
 * Turnkey starter routines hosted directly by TinyCloud One's Private Assistant.
 * Gives new visitors immediate value with zero internal jargon.
 */
export function FeedOnboardingCard({
  cardCount = 0,
  onStartAgentOnboarding,
  onUsePrivateAgent,
  onDismiss,
  onActivateRoutines,
}: FeedOnboardingCardProps) {
  const [selected, setSelected] = useState<string[]>(() =>
    STARTER_ROUTINES.filter((r) => r.defaultOn).map((r) => r.id),
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [started, setStarted] = useState(false);

  const toggleRoutine = (id: string) => {
    setStarted(false);
    setSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const handleStartRoutines = () => {
    setStarted(true);
    onActivateRoutines?.(selected);
    onUsePrivateAgent();
  };

  const selectedCount = selected.length;

  return (
    <section
      data-feed-onboarding-card=""
      aria-labelledby="feed-onboarding-card-title"
      className="mb-5 rounded-[24px] border border-black/[0.08] bg-white p-5 shadow-[0_12px_32px_-24px_rgba(15,23,42,0.16)] sm:p-6 dark:border-white/[0.09] dark:bg-[#111318] dark:shadow-[0_18px_40px_-24px_rgba(0,0,0,0.65)]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3.5">
          <PrivateCloudCharacter
            mood={started ? "happy" : hoveredId ? "thinking" : "greeting"}
            size="sm"
            className="mt-0.5 hidden sm:inline-flex"
          />
          <div className="min-w-0 space-y-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-600/25 bg-emerald-500/[0.07] px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-800 dark:border-emerald-400/25 dark:text-emerald-300">
              <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
              Vault only · Private Assistant ready
            </span>
            <h2
              id="feed-onboarding-card-title"
              className="font-display text-[20px] font-medium leading-[26px] tracking-[-0.02em] text-foreground"
            >
              Pick a few routines for your Private Assistant.
            </h2>
            <p className="max-w-[58ch] text-[13.5px] leading-[20px] text-muted-foreground">
              Not sure where to start? Turn on the routines you want and I will handle them privately inside your
              TinyCloud where only you can unlock them.
              {cardCount > 0 &&
                ` ${cardCount} waiting ${cardCount === 1 ? "update" : "updates"} ready to organize.`}
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss feed setup card"
          onClick={onDismiss}
          className={`flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground dark:hover:bg-white/[0.06] ${focusRing}`}
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </div>

      {/* Turnkey 1-Tap Starter Routines */}
      <div className="mt-4 grid gap-2 sm:grid-cols-2" role="group" aria-label="Starter routines">
        {STARTER_ROUTINES.map((routine) => {
          const active = selected.includes(routine.id);
          return (
            <button
              key={routine.id}
              type="button"
              aria-pressed={active}
              data-starter-routine={routine.id}
              onMouseEnter={() => setHoveredId(routine.id)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => toggleRoutine(routine.id)}
              className={cn(
                "tap-transparent flex min-h-11 items-start gap-2.5 rounded-2xl border p-3.5 text-left transition-all",
                active
                  ? "border-indigo-500/45 bg-indigo-500/[0.06] dark:border-indigo-400/40 dark:bg-indigo-400/[0.08]"
                  : "border-black/[0.08] bg-[#FAF9F6] hover:border-black/[0.16] dark:border-white/[0.08] dark:bg-[#151820]",
                focusRing,
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                  active
                    ? "border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500"
                    : "border-black/[0.22] bg-white dark:border-white/[0.25] dark:bg-[#111318]",
                )}
              >
                {active && <CheckIcon className="size-3" />}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-semibold leading-snug text-foreground">
                  {routine.title}
                </span>
                <span className="mt-0.5 block text-[11.5px] leading-relaxed text-muted-foreground">
                  {routine.detail}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-black/[0.06] pt-4 dark:border-white/[0.07]">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-use-private-agent-btn=""
            onClick={handleStartRoutines}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90 ${focusRing}`}
          >
            <CheckIcon aria-hidden className="size-3.5" />
            <span>
              {selectedCount > 0
                ? `Start ${selectedCount} ${selectedCount === 1 ? "routine" : "routines"} with Private Assistant`
                : "Start with Private Assistant"}
            </span>
          </button>
          <button
            type="button"
            data-open-onboarding-btn=""
            onClick={onStartAgentOnboarding}
            className={`inline-flex min-h-10 items-center rounded-full border border-indigo-500/35 bg-indigo-500/[0.08] px-4 text-[13px] font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/[0.14] dark:text-indigo-200 ${focusRing}`}
          >
            Connect an outside agent
          </button>
        </div>

        <div className="flex items-center gap-2.5 text-muted-foreground/80" aria-label="Supported external agents">
          <ClaudeLogo className="size-3.5" />
          <OpenAILogo className="size-3.5" />
          <GrokLogo className="size-3.5" />
          <CursorLogo className="size-3.5" />
          <McpLogo className="size-3.5" />
        </div>
      </div>
    </section>
  );
}
