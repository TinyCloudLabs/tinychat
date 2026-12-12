// The signed-out front page of TinyCloud One: cohesive Swiss Ink & Paper editorial
// atmosphere, unified private-database + any-agent + scrollable-feed story,
// interactive live feed & database stage, technical proof, and closing invitation.
import { ArrowRightIcon, TerminalIcon } from "lucide-react";

import { AppTileIcon, type GlyphId } from "@/apps/icons";
import { BuildInfoLine } from "@/components/BuildInfoLine";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import type { AppState } from "@/lib/appState";
import { errorLinkFor } from "@/lib/authErrors";
import { APP_NAME } from "@/lib/homeSite";
import { WELCOME_LEARN_MORE, WELCOME_LEARN_MORE_LEAD } from "@/lib/homeStrings";
import { bootMessage } from "@/shell/BootSurface";
import { AgentPromptCard } from "./AgentPromptCard";
import { PrivateCloudCharacter } from "./PrivateCloudCharacter";
import { TinyCloudWordmark } from "./ProviderLogos";
import { WelcomeShowcase } from "./WelcomeShowcase";

const TRUTHS: readonly { glyph: GlyphId; title: string; line: string }[] = [
  {
    glyph: "drive",
    title: "Only you hold the permissions",
    line: "Your calls, docs, and AI history stay in your own TinyCloud space—encrypted at rest, isolated per owner, and readable only by agents you explicitly authorize.",
  },
  {
    glyph: "credentials",
    title: "Private AI inside, any agent at the gate",
    line: "Work over your most sensitive context with built-in Private AI, and onboard existing agents like Claude, Codex, or Grok onto one folder at a time.",
  },
  {
    glyph: "share",
    title: "One scrollable feed, not ten tabs",
    line: "Every agent meets you in a single visual stream of tradeoffs, diffs, voice notes, and one-tap approvals instead of walls of small black text.",
  },
];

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
    <div className="relative flex min-h-full flex-col bg-[#FAF9F6] text-foreground dark:bg-[#090A0D]">
      {/* Understated architectural top hair-tint in Light, subtle cobalt wash in Dark */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px] dark:hidden"
        style={{
          backgroundImage:
            "radial-gradient(84% 64% at 50% -8%, rgba(79, 70, 229, 0.06), rgba(250, 249, 246, 0) 76%)",
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 hidden h-[520px] dark:block"
        style={{
          backgroundImage:
            "radial-gradient(84% 64% at 50% -8%, rgba(129, 140, 248, 0.10), rgba(9, 10, 13, 0) 76%)",
        }}
      />

      {/* Sticky Translucent Header */}
      <header className="sticky top-0 z-20 flex items-center gap-3 border-b border-black/[0.07] bg-[#FAF9F6]/92 px-4 py-3 backdrop-blur-md sm:px-6 dark:border-white/[0.08] dark:bg-[#090A0D]/92">
        <div className="flex items-center gap-2">
          <TinyCloudWordmark className="h-7 sm:h-8" alt="TinyCloud" />
          <span className="rounded-full border border-black/[0.08] bg-[#F3F2ED] px-2.5 py-0.5 font-display text-xs font-medium text-foreground dark:border-white/[0.10] dark:bg-[#151820]">
            One
          </span>
        </div>
        <div className="ml-auto flex items-center gap-2.5">
          <ThemeToggle />
          <Button variant="outline" className="px-4 font-medium fine:h-9" disabled={busy} onClick={onSignIn}>
            Sign in
          </Button>
        </div>
      </header>

      <div className="relative z-10 mx-auto w-full max-w-6xl min-w-0 flex-1 px-4 pb-16 pt-10 sm:px-8 sm:pt-14 lg:px-12">
        {/* Centered Editorial Hero */}
        <div className="mx-auto max-w-4xl text-center">
          <div className="mb-4 flex justify-center">
            <PrivateCloudCharacter mood="greeting" size="lg" interactive />
          </div>
          <h1 className="font-display text-[36px] font-normal leading-[1.06] tracking-[-0.028em] text-foreground sm:text-[52px] lg:text-[60px]">
            Your private database for AI.
            <br />
            <span className="italic text-indigo-700 dark:text-indigo-300">Any agent. One living feed.</span>
          </h1>

          <p className="mx-auto mt-5 max-w-2xl text-base leading-relaxed text-[#3F3F46] sm:text-[18px] sm:leading-[1.55] dark:text-[#D4D4D8]">
            Keep your calls, files, and memory in one private space governed by keys you control. Run built-in Private
            AI over everything you keep, onboard existing agents like Claude, Codex, or Grok onto one folder at a time,
            and review it all in one scrollable Feed shaped around how you decide.
          </p>

          {(busy || error) && (
            <p role="status" className="mt-4 text-sm font-medium text-foreground">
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

          <div className="mt-8 flex flex-col items-center justify-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={onSignIn}
              className="tap-transparent inline-flex min-h-12 items-center gap-2.5 rounded-full bg-primary px-8 text-base font-medium text-primary-foreground shadow-[0_1px_0_rgba(255,255,255,0.16)_inset,0_14px_34px_-12px_rgba(15,23,42,0.38)] transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50"
            >
              <span>{busy ? "Signing in…" : `Sign in to ${APP_NAME}`}</span>
              {!busy && <ArrowRightIcon aria-hidden className="size-4" />}
            </button>

            <span className="text-xs tracking-wide text-muted-foreground">
              Opens in your browser. New here? We set up your space. Back again? You are straight in.
            </span>
          </div>
        </div>

        {/* Act A + Act B: Scrollable Feed & Live Database Stage + Unified Comparison */}
        <WelcomeShowcase />

        {/* Three Editorial Truths */}
        <section
          aria-label="Why TinyCloud One"
          className="mt-20 grid gap-10 border-t border-black/[0.08] pt-14 sm:grid-cols-3 dark:border-white/[0.09]"
        >
          {TRUTHS.map((item) => (
            <div key={item.title} className="space-y-3">
              <AppTileIcon id={item.glyph} className="size-10 shrink-0" />
              <h2 className="font-display text-xl font-medium tracking-tight text-foreground">{item.title}</h2>
              <p className="text-sm leading-relaxed text-muted-foreground">{item.line}</p>
            </div>
          ))}
        </section>

        {/* Quiet Under-the-Hood Technical Proof Strip */}
        <section aria-label="Under the hood" className="mt-16 border-t border-black/[0.08] pt-10 dark:border-white/[0.09]">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
            Under the hood
          </p>
          <div className="mt-4 grid gap-6 text-sm leading-relaxed text-muted-foreground sm:grid-cols-3">
            <div>
              <h3 className="font-semibold text-foreground">Passkey permissions &amp; recovery</h3>
              <p className="mt-1">
                Your space is gated by cryptographic permissions unlocked with a standard browser Passkey (no extension
                required), synced across your devices through iCloud Keychain or your password manager, with sealed E2EE
                paths for sensitive transcripts and bot history.
              </p>
            </div>
            <div>
              <h3 className="font-semibold text-foreground">Isolated hardware inference</h3>
              <p className="mt-1">
                Built-in Private AI runs open-weights models (Kimi K3, GLM-5.3, Qwen 3.6) inside attested Intel TDX
                enclaves. TinyCloud&apos;s backend neither logs nor stores messages.
              </p>
            </div>
            <div>
              <h3 className="font-semibold text-foreground">Web, Mac, mobile &amp; agents</h3>
              <p className="mt-1">
                Start in your browser today. Add the Mac app for local call recording, the mobile app for voice notes,
                or connect external agents via CLI with temporary permissions.
              </p>
            </div>
          </div>
        </section>

        {/* Developer CLI Disclosure */}
        <details className="group mt-12 border-y border-black/[0.08] py-4 dark:border-white/[0.09]">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-foreground fine:min-h-9">
            <span className="flex items-center gap-2.5">
              <TerminalIcon aria-hidden className="size-4 text-muted-foreground" />
              <span>For developers: Connect an external CLI or coding agent</span>
            </span>
            <span className="text-sm font-normal text-muted-foreground group-open:hidden">View prompt</span>
            <span className="hidden text-sm font-normal text-muted-foreground group-open:inline">Hide</span>
          </summary>
          <div className="[&>section]:mt-3 [&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0">
            <AgentPromptCard />
          </div>
        </details>

        {/* Unified Editorial Closing Band */}
        <section className="mt-16 border-t border-black/[0.08] pb-4 pt-14 text-center dark:border-white/[0.09]">
          <div className="mx-auto max-w-2xl">
            <h2 className="font-display text-3xl font-normal tracking-tight text-foreground sm:text-4xl">
              One private database.{" "}
              <span className="whitespace-nowrap italic text-indigo-700 dark:text-indigo-300">
                Every agent on your terms.
              </span>
            </h2>
            <div className="mt-6 flex flex-col items-center justify-center gap-4">
              <button
                type="button"
                disabled={busy}
                onClick={onSignIn}
                className="tap-transparent inline-flex min-h-12 items-center gap-2.5 rounded-full bg-primary px-8 text-base font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50"
              >
                <span>{busy ? "Signing in…" : `Sign in to ${APP_NAME}`}</span>
                {!busy && <ArrowRightIcon aria-hidden className="size-4" />}
              </button>
              <p className="text-sm text-muted-foreground">
                {WELCOME_LEARN_MORE_LEAD}{" "}
                <a
                  href="https://tinycloud.xyz"
                  className="inline-flex min-h-11 min-w-11 items-center font-medium text-foreground underline underline-offset-4 fine:min-h-0 fine:min-w-0"
                >
                  {WELCOME_LEARN_MORE}
                </a>
              </p>
            </div>
          </div>
        </section>
      </div>

      <div className="relative z-10 flex justify-center py-3">
        <BuildInfoLine />
      </div>
    </div>
  );
}
