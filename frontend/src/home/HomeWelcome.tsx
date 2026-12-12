import { lazy, Suspense, useRef, useState } from "react";
import { ArrowDownIcon, ArrowRightIcon, ChevronDownIcon } from "lucide-react";

import { BuildInfoLine } from "@/components/BuildInfoLine";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import type { AppState } from "@/lib/appState";
import { errorLinkFor } from "@/lib/authErrors";
import { APP_NAME } from "@/lib/homeSite";
import { WELCOME_LEARN_MORE } from "@/lib/homeStrings";
import { bootMessage } from "@/shell/BootSurface";
import { AgentPromptCard } from "./AgentPromptCard";
import { DecisionPreview } from "./DecisionPreview";
import { TinyCloudWordmark } from "./ProviderLogos";

const WorkspacePreview = lazy(() => import("./WelcomeShowcase").then(m => ({ default: m.WelcomeShowcase })));

export function HomeWelcome({
  state,
  error,
  onSignIn,
}: {
  state: AppState;
  error: string | null;
  onSignIn: () => void;
}) {
  const busy = state === "connecting" || state === "signing";
  const errorLink = error ? errorLinkFor(error) : null;
  const feed = useRef<HTMLDivElement>(null);
  const [explore, setExplore] = useState(false);

  return (
    <div className="relative flex min-h-full flex-col bg-[#FAF9F6] text-foreground dark:bg-[#090A0D]">
      <header className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-border bg-[#FAF9F6]/95 px-3 py-3 backdrop-blur-md sm:px-8 dark:bg-[#090A0D]/95">
        <div className="flex items-center gap-[0.1em] font-[Arial,sans-serif] text-lg font-bold leading-none tracking-[-0.05em] text-[#151A2D] sm:text-[21px] dark:invert dark:hue-rotate-180">
          <TinyCloudWordmark className="h-7 sm:h-8" />
          <span className="translate-y-[0.04em] lowercase">One</span>
        </div>
        <div className="flex items-center gap-1 sm:gap-3">
          <ThemeToggle />
          <Button variant="outline" aria-label={`Sign in to ${APP_NAME}`} className="rounded-full px-3" disabled={busy} onClick={onSignIn}>
            Sign in
          </Button>
        </div>
      </header>

      <div className="mx-auto w-full max-w-6xl flex-1 px-4 pb-8 pt-8 sm:px-8 sm:pt-14">
        <div className="text-center">
          <h1 className="font-display text-[clamp(2.375rem,6vw,4.5rem)] font-normal leading-[1.12] tracking-[-0.035em]">
            Know more.{" "}
            <span className="block italic text-indigo-700 sm:inline dark:text-indigo-300">Reveal less.</span>
          </h1>
          <p className="mt-4 text-pretty leading-relaxed text-foreground/80 sm:text-xl">
            A private agent for work and life.<br />
            One Feed to bring all your agents together.
          </p>
          {(busy || error) && (
            <p role="status" className="mt-4 text-sm font-medium">{bootMessage(state, error)}</p>
          )}
          {errorLink && (
            <a href={errorLink.href} target="_blank" rel="noreferrer" className="mt-1 inline-flex min-h-11 items-center text-sm underline">
              {errorLink.label}
            </a>
          )}
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2 sm:gap-3">
            <Button className="h-12 rounded-full px-6 text-base" disabled={busy} onClick={onSignIn}>
              {busy ? "Signing in…" : "Create your private space"}
              {!busy && <ArrowRightIcon aria-hidden className="size-4" />}
            </Button>
            <Button variant="outline" className="h-12 rounded-full bg-card px-5 text-base" onClick={() => {
              feed.current?.focus({ preventScroll: true });
              feed.current?.scrollIntoView({ block: "start" });
            }}>
              Try the Feed <ArrowDownIcon aria-hidden className="size-4" />
            </Button>
          </div>
        </div>

        <div ref={feed} tabIndex={-1} className="mx-auto mt-10 max-w-3xl scroll-mt-24 outline-none">
          <DecisionPreview />
          <details className="group mt-6 border-y border-border py-2">
            <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 text-sm font-medium">
              Connect an agent you already use
              <ChevronDownIcon aria-hidden className="size-4 group-open:rotate-180" />
            </summary>
            <AgentPromptCard />
          </details>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <button type="button" className="min-h-11 hover:underline" aria-expanded={explore}
              onClick={() => setExplore(!explore)}>
              {explore ? "Hide sample workspace" : "Explore more examples, including code review"}
            </button>
            <a href="https://tinycloud.xyz" className="inline-flex min-h-11 items-center underline underline-offset-4">
              {WELCOME_LEARN_MORE}
            </a>
          </div>
        </div>
        {explore && (
          <Suspense fallback={<p role="status" className="mt-4 text-center">Loading sample workspace…</p>}>
            <WorkspacePreview />
          </Suspense>
        )}
      </div>
      <div className="flex justify-center py-3"><BuildInfoLine /></div>
    </div>
  );
}
