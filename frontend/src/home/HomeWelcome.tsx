// The signed-out front page of TinyCloud One: shows visually how private voice
// & call capture, built-in Private AI, user-owned memory, and the 1-tap Agent
// Feed fit together for high-agency builders and developers alike.
import { ArrowRightIcon, KeyRoundIcon, MicIcon, ShieldCheckIcon, SparklesIcon, TerminalIcon } from "lucide-react";

import { BuildInfoLine } from "@/components/BuildInfoLine";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import type { AppState } from "@/lib/appState";
import { errorLinkFor } from "@/lib/authErrors";
import { APP_NAME } from "@/lib/homeSite";
import { WELCOME_LEARN_MORE, WELCOME_LEARN_MORE_LEAD, WELCOME_TITLE } from "@/lib/homeStrings";
import { bootMessage } from "@/shell/BootSurface";
import { AgentPromptCard } from "./AgentPromptCard";
import { WelcomeShowcase } from "./WelcomeShowcase";

const PILLARS = [
  {
    icon: MicIcon,
    title: "Private Voice & Call Capture",
    body: "Capture voice notes and in-person talks anywhere, record computer calls without bots on the Mac app, or sync Granola & Meet.",
  },
  {
    icon: ShieldCheckIcon,
    title: "Built-in Private AI",
    body: "Ready on Day 1 with zero setup. Ask across sensitive meetings, notes, finances, or docs with zero retention.",
  },
  {
    icon: KeyRoundIcon,
    title: "AIs Onboard to Your Space",
    body: "Keep sensitive folders sealed, and grant scoped, revocable memory to Claude, ChatGPT, Grok, or coding agents.",
  },
  {
    icon: SparklesIcon,
    title: "One Calm 1-Tap Feed",
    body: "Stop babysitting AI chats and terminals. Finished briefs and quick decisions come to you — and clear to zero.",
  },
] as const;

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

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 flex items-center gap-3 border-b border-border/70 bg-background/85 px-4 py-3 backdrop-blur-md sm:px-6">
        <img src="/icons/pwa-192.png" alt="" className="size-8 rounded-xl" />
        <span className="font-display text-headline">{WELCOME_TITLE}</span>
        <div className="ml-auto flex items-center gap-2">
          <ThemeToggle />
          <Button variant="outline" className="px-4 fine:h-9" disabled={busy} onClick={onSignIn}>
            Sign in
          </Button>
        </div>
      </header>

      <div className="mx-auto w-full max-w-5xl min-w-0 flex-1 px-4 pb-14 pt-8 sm:px-6 sm:pt-11">
        {/* Concise Hero + Passkey CTA */}
        <div className="max-w-3xl">
          <div className="inline-flex items-center gap-2 rounded-full border border-border bg-surface-2/70 px-3 py-1 text-xs font-medium text-muted-foreground">
            <KeyRoundIcon aria-hidden className="size-3.5 text-foreground" />
            <span>Bot-free voice &amp; Mac call capture · Built-in Private AI · Your Passkey-locked space</span>
          </div>

          <h1 className="mt-4 font-display text-3xl font-semibold tracking-tight text-foreground sm:text-5xl sm:leading-[1.12]">
            Intelligence and memory on your terms.
          </h1>

          <p className="mt-3.5 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
            Capture meetings and voice notes without third-party bots, think freely with built-in Private AI, and steer
            every AI and agent from one calm Feed — in a private space you control.
          </p>

          {(busy || error) && (
            <p role="status" className="mt-3 text-sm font-medium text-foreground">
              {bootMessage(state, error)}
            </p>
          )}
          {errorLink && (
            <a
              href={errorLink.href}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-flex min-h-11 items-center text-sm text-primary underline underline-offset-4 fine:min-h-0"
            >
              {errorLink.label}
            </a>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <Button className="h-11 gap-2 px-6 text-sm font-semibold fine:h-11" disabled={busy} onClick={onSignIn}>
              <span>{busy ? "Signing in…" : `Sign in to ${APP_NAME}`}</span>
              {!busy && <ArrowRightIcon aria-hidden className="size-4" />}
            </Button>
            <span className="text-xs text-muted-foreground">
              10-second Touch ID / Face ID · Works out of the box, zero agent setup needed
            </span>
          </div>
        </div>

        {/* Interactive Visual Product Stage */}
        <WelcomeShowcase />

        {/* 4 Crisp Pillar Cards */}
        <section aria-label="Why TinyCloud One" className="mt-12 grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
          {PILLARS.map((pillar) => {
            const Icon = pillar.icon;
            return (
              <div key={pillar.title} className="rounded-2xl border border-border bg-card p-4">
                <span className="grid size-9 place-items-center rounded-xl bg-surface-2 text-foreground">
                  <Icon aria-hidden className="size-4" />
                </span>
                <h2 className="mt-3 font-display text-base font-semibold text-foreground">{pillar.title}</h2>
                <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{pillar.body}</p>
              </div>
            );
          })}
        </section>

        {/* Optional External Agent Disclosure */}
        <details className="group mt-10 rounded-2xl border border-border bg-chrome/60 px-4 py-3.5 sm:px-5">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-sm font-medium text-foreground fine:min-h-9">
            <span className="flex items-center gap-2.5">
              <TerminalIcon aria-hidden className="size-4 text-muted-foreground" />
              <span>Use Claude, ChatGPT, Grok, personal bots, or coding agents like Codex &amp; Paseo? Connect them anytime</span>
            </span>
            <span className="text-xs text-muted-foreground group-open:hidden">Show setup prompt</span>
            <span className="hidden text-xs text-muted-foreground group-open:inline">Hide</span>
          </summary>
          <div className="[&>section]:mt-3 [&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0">
            <AgentPromptCard />
          </div>
        </details>

        {/* Bottom CTA & Learn More */}
        <div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-6 text-sm text-muted-foreground">
          <p>
            {WELCOME_LEARN_MORE_LEAD}{" "}
            <a
              href="https://tinycloud.xyz"
              className="inline-flex min-h-11 min-w-11 items-center font-medium text-foreground underline underline-offset-4 fine:min-h-0 fine:min-w-0"
            >
              {WELCOME_LEARN_MORE}
            </a>
          </p>
          <Button variant="outline" className="fine:h-9" disabled={busy} onClick={onSignIn}>
            {busy ? "Signing in…" : "Get started with Passkey"}
          </Button>
        </div>
      </div>

      <div className="flex justify-center py-3">
        <BuildInfoLine />
      </div>
    </div>
  );
}
