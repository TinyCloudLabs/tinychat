import { SparklesIcon, XIcon } from "lucide-react";
import { focusRing } from "../cardKit";
import "../blocks/tokens.css";

export interface FeedOnboardingCardProps {
  /** Number of work/agent cards currently arriving without a feed operator or rhythm. */
  cardCount?: number;
  onStartAgentOnboarding: () => void;
  onUsePrivateAgent: () => void;
  onDismiss: () => void;
}

/**
 * Calm top-of-feed invitation shown when no feed operator or policy is configured yet.
 * Leads directly into the guided onboarding flow (bring your own agent or TinyCloud Private Agent).
 */
export function FeedOnboardingCard({
  cardCount = 0,
  onStartAgentOnboarding,
  onUsePrivateAgent,
  onDismiss,
}: FeedOnboardingCardProps) {
  return (
    <section
      data-feed-onboarding-card=""
      aria-labelledby="feed-onboarding-card-title"
      className="mb-5 rounded-[24px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <span className="af-status-pill af-status-pill--accent inline-flex items-center gap-1">
            <SparklesIcon aria-hidden className="size-3 shrink-0" />
            No feed agent active yet
          </span>
          <h2
            id="feed-onboarding-card-title"
            className="text-[18px] font-medium leading-[24px] tracking-[-0.25px] text-[var(--af-ink-primary)]"
          >
            No agent is operating your feed yet
          </h2>
          <p className="max-w-[54ch] text-[13.5px] leading-[20px] text-[var(--af-ink-secondary)]">
            {cardCount > 0
              ? `Right now ${cardCount} ${cardCount === 1 ? "card arrives" : "cards arrive"} in raw chronological order—even work updates at night. Connect your own agent to shape your rhythm and curate daily cards, or let TinyCloud's Private Agent run it.`
              : "Connect your own agent to shape your daily rhythm, keep evenings calm, and curate personal cards—or let TinyCloud's built-in Private Agent run it."}
          </p>
        </div>
        <button
          type="button"
          aria-label="Dismiss feed setup card"
          onClick={onDismiss}
          className={`flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--af-ink-meta)] transition-colors hover:bg-[var(--af-bg-surface-hover)] hover:text-[var(--af-ink-primary)] ${focusRing}`}
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-open-onboarding-btn=""
          onClick={onStartAgentOnboarding}
          className={`af-pill-btn h-10 bg-[var(--af-accent)] px-4 text-[13.5px] text-white hover:opacity-95 ${focusRing}`}
        >
          Set up your feed agent
        </button>
        <button
          type="button"
          data-use-private-agent-btn=""
          onClick={onUsePrivateAgent}
          className={`af-pill-btn af-pill-btn--tune h-10 px-4 text-[13.5px] ${focusRing}`}
        >
          Use TinyCloud Private Agent
        </button>
      </div>
    </section>
  );
}
