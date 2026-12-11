// Signed-out and cold-start TrustBot hero (Juice View 1 & View 2), lazy-loaded from BootSurface so @winkfold/avatars
// stays out of the entry chunk while preserving drafts typed before OpenKey sign-in.
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUpIcon } from "lucide-react";

import { BuildInfoLine } from "@/components/BuildInfoLine";
import { Button } from "@/components/ui/button";
import type { AppState } from "../lib/appState";
import { ACCOUNT_SETUP_DECLINED_MESSAGE, ACCOUNT_SETUP_DECLINED_RETRY_LABEL } from "../lib/accountSetup";
import { APP_NAME, PRODUCT_PAGE_URL } from "../lib/homeSite";
import { LANDING_LINK_LABEL } from "../lib/homeStrings";
import { BotAvatar, MAIN_BOT } from "./BotAvatar";
import { BOTS_STRINGS } from "./botsStrings";
import { readSignedOutTrustBotDraft, saveSignedOutTrustBotDraft } from "./signedOutDraft";

const STARTER_CHIPS = [
  { label: "Evening Feed", prompt: "Summarize my Evening Feed" },
  { label: "Meetings", prompt: "Prep notes for my next meetings" },
  { label: "Search web", prompt: "Search web for " },
] as const;

export interface SignedOutTrustBotHeroProps {
  state: AppState;
  error: string | null;
  message: string;
  errorLink: { href: string; label: string } | null;
  onAction: () => void;
  voiceNotes?: ReactNode;
  home?: boolean;
}

export function SignedOutTrustBotHero({ state, error, message, errorLink, onAction, voiceNotes, home }: SignedOutTrustBotHeroProps) {
  const [draft, setDraft] = useState(() => readSignedOutTrustBotDraft());
  const inputRef = useRef<HTMLInputElement>(null);
  const waking = state === "connecting" || state === "signing";

  const updateDraft = (next: string) => {
    setDraft(next);
    saveSignedOutTrustBotDraft(next);
  };

  const startSignIn = () => {
    saveSignedOutTrustBotDraft(draft);
    onAction();
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    startSignIn();
  };

  const signInLabel = error === ACCOUNT_SETUP_DECLINED_MESSAGE ? ACCOUNT_SETUP_DECLINED_RETRY_LABEL : "Sign in";

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground" data-signed-out-trustbot-hero="">
      <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-4 sm:px-6">
        <div className="flex items-center gap-2">
          <h1 className="sr-only">{APP_NAME}</h1>
        </div>
        <div className="inline-flex items-center gap-2 rounded-full border border-border/70 bg-chrome px-3 py-1 text-meta font-medium text-muted-foreground">
          {waking ? <span aria-hidden className="size-2 rounded-full bg-amber-500 motion-safe:animate-pulse" /> : null}
          <span>{waking ? "Waking up" : "Confidential"}</span>
        </div>
        <div className="flex items-center justify-end">
          {!waking ? (
            <button
              type="button"
              onClick={startSignIn}
              className="tap-transparent inline-flex min-h-11 items-center rounded-full border border-border bg-card px-4 text-meta font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
            >
              {signInLabel}
            </button>
          ) : null}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-4 text-center">
        <div className="flex w-full max-w-md flex-col items-center gap-4">
          <div className={waking ? "-rotate-6 transition-transform duration-300" : "transition-transform duration-300"}>
            <BotAvatar bot={MAIN_BOT} size={82} motion="auto" interactive={!waking} decorative />
          </div>

          {waking ? (
            <div className="flex flex-col items-center gap-1.5">
              <p className="text-body font-medium text-foreground">Putting it together…</p>
              <p className="text-callout text-muted-foreground">{message}</p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <p className="text-title-2 font-medium tracking-tight text-foreground">{BOTS_STRINGS.ask}</p>
              <p role={error ? "status" : undefined} className="text-callout text-muted-foreground">{message}</p>
              {errorLink ? (
                <a href={errorLink.href} target="_blank" rel="noreferrer" className="text-callout text-primary underline underline-offset-4">
                  {errorLink.label}
                </a>
              ) : null}
              <Button
                type="button"
                onClick={startSignIn}
                className="mt-2 h-10 rounded-full px-6 font-medium"
              >
                {signInLabel}
              </Button>
              {home ? (
                <a href={PRODUCT_PAGE_URL} className="mt-1 text-callout text-muted-foreground underline underline-offset-4 hover:text-foreground">
                  {LANDING_LINK_LABEL}
                </a>
              ) : null}
            </div>
          )}
          {voiceNotes}
        </div>
      </div>

      <div className="mx-auto w-full max-w-2xl shrink-0 px-4 pb-4 pt-2">
        {!waking ? (
          <div className="mb-2.5 flex flex-wrap items-center justify-center gap-2">
            {STARTER_CHIPS.map((chip) => (
              <button
                key={chip.label}
                type="button"
                onClick={() => {
                  updateDraft(chip.prompt);
                  inputRef.current?.focus();
                }}
                className="tap-transparent inline-flex min-h-11 items-center rounded-full border border-border/70 bg-chrome px-3.5 text-meta font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-8"
              >
                {chip.label}
              </button>
            ))}
          </div>
        ) : null}

        <form
          onSubmit={onSubmit}
          className="flex items-center gap-2 rounded-3xl border border-border bg-card py-1.5 pl-4 pr-1.5 shadow-xs focus-within:ring-2 focus-within:ring-ring"
        >
          <input
            ref={inputRef}
            type="text"
            value={draft}
            onChange={(event) => updateDraft(event.target.value)}
            placeholder={BOTS_STRINGS.messageMain}
            aria-label={BOTS_STRINGS.messageMain}
            className="min-h-11 min-w-0 flex-1 bg-transparent py-2 text-base text-foreground placeholder:text-muted-foreground focus:outline-none fine:min-h-9 fine:text-body"
          />
          <button
            type="submit"
            aria-label={signInLabel}
            className="tap-transparent flex size-11 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:size-9"
          >
            <ArrowUpIcon aria-hidden className="size-4" />
          </button>
        </form>

        <div className="mt-3 flex justify-center">
          <BuildInfoLine />
        </div>
      </div>
    </div>
  );
}

export default SignedOutTrustBotHero;
