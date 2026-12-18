// Which agent is acting, and on which platform. Each agent has its own mark, its first letter in its own colour, the
// same on its cards and its details (AgentMark). The platform comes only from what the agent says about itself, an
// optional `agent` object in a card's payload ({ kind, model, runsOn, job }); without one there is no platform, and
// nothing is guessed from a name. Platforms show by name: the makers' marks need each maker's permission first.
import type { ReactNode } from "react";
import { SCREEN_NAME } from "@/lib/homeStrings";

export interface Platform { name: string }
/** What an agent says it is: its platform (`kind`), its model and where it runs, each as the agent reports it. */
/** `job`: what the agent is working on, as it says (payload.agent.job). */
export interface AgentProfile { platform?: Platform; model?: string; runsOn?: string; job?: string }

// The platforms on agents.tinycloud.xyz, by the `kind` an agent reports, with their usual names.
const PLATFORMS: Record<string, Platform> = {
  claude: { name: "Claude" },
  "claude-code": { name: "Claude Code" },
  chatgpt: { name: "ChatGPT" },
  codex: { name: "Codex" },
  cursor: { name: "Cursor" },
  gemini: { name: "Gemini" },
  grok: { name: "Grok" },
  hermes: { name: "Hermes" },
  muse: { name: "Muse" },
  openclaw: { name: "OpenClaw" },
  opencode: { name: "OpenCode" },
  perplexity: { name: "Perplexity" },
};

/** A reported platform: a known one by its usual name, any other by the name the agent gave. */
export function platformOf(kind: string): Platform {
  return PLATFORMS[kind.trim().toLowerCase().replace(/[\s_]+/g, "-")] ?? { name: kind.trim() };
}

const reported = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : undefined;
/** The card's `payload.agent`, or undefined when the agent said nothing about itself. */
export function agentProfile(payload: Record<string, unknown> | undefined): AgentProfile | undefined {
  const agent = payload?.agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return undefined;
  const fields = agent as Record<string, unknown>;
  const kind = reported(fields.kind), model = reported(fields.model), runsOn = reported(fields.runsOn), job = reported(fields.job);
  if (!kind && !model && !runsOn && !job) return undefined;
  return { ...(kind ? { platform: platformOf(kind) } : {}), ...(model ? { model } : {}), ...(runsOn ? { runsOn } : {}), ...(job ? { job } : {}) };
}

// White letters on each of these pass 4.5:1, and each stands out on the light and the dark background.
const MARK_COLOURS = ["bg-sky-700", "bg-emerald-700", "bg-violet-700", "bg-amber-700", "bg-rose-700", "bg-teal-700", "bg-indigo-700", "bg-fuchsia-700"] as const;
/**
 * An agent's colour, from its key (agentKey). Colours go out in order of first appearance on the page, so the first
 * eight agents shown never share one (design critique #11: a hash gave Studio and Kiln the same teal); the same
 * agent keeps its colour for as long as the page is open.
 */
const given = new Map<string, string>();
export function markColour(key: string): string {
  let colour = given.get(key);
  if (!colour) { colour = MARK_COLOURS[given.size % MARK_COLOURS.length]!; given.set(key, colour); }
  return colour;
}
export const markLetter = (name: string) => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toLocaleUpperCase();

/** The agent's mark. Its name is always written beside it, so the mark itself is not read out. */
export function AgentMark({ agentKey, name, small = false }: { agentKey: string; name: string; small?: boolean }) {
  return <span aria-hidden data-agent-mark className={`inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-white ${small ? "size-7 text-xs" : "size-9 text-sm motion-safe:transition-transform motion-safe:hover:-translate-y-0.5"} ${markColour(agentKey)}`}>{markLetter(name)}</span>;
}

/**
 * The platform's name. `chip` draws it as the card's chip; otherwise it sits inline in a line of text. `logoOnly`
 * (the compact card's tight line) keeps the name; it is here so a maker's mark can replace it once permitted.
 */
export function PlatformName({ platform, chip = false }: { platform: Platform; chip?: boolean; logoOnly?: boolean }) {
  return <span data-platform={platform.name} className={`inline-flex min-w-0 items-center gap-1.5 ${chip ? "max-w-full shrink-0 rounded-full border border-border px-2 py-0.5 text-xs font-medium" : ""}`}>
    <span className="truncate">{platform.name}</span>
  </span>;
}

/**
 * What the page knows about an agent, in plain rows: what it is, its model and where it runs as the agent reports
 * them, and what its connection lets it do. A fact the page does not have is left out. Home records neither when an
 * agent was connected nor when its access ends, and an agent is disconnected outside Home, so neither shows here.
 */
export function AgentDetails({ name, via, profile, connectedAgent, onOpen }: { name: string; via?: string; profile?: AgentProfile; connectedAgent?: boolean; onOpen?: () => void }) {
  const rows: [string, ReactNode][] = [];
  if (profile?.job) rows.push(["Working on", profile.job]);
  if (profile?.platform) rows.push([connectedAgent ? "Reported app" : "What it is", <PlatformName platform={profile.platform} />]);
  if (profile?.model) rows.push([connectedAgent ? "Reported model" : "Model", profile.model]);
  if (profile?.runsOn) rows.push([connectedAgent ? "Reported host" : "Runs on", profile.runsOn]);
  if (via) rows.push(["Posts through", via]);
  if (!connectedAgent) rows.push(["It can", via ? `Reach you on cards ${via} posts, and read your answers to them` : `Post cards to your ${SCREEN_NAME} and read your answers to them`]);
  return <section aria-label={`About ${name}`} className="space-y-2 rounded-xl bg-muted/50 p-3 text-sm">
    {connectedAgent && <p>This card came through a separate Feed connection. Replies go back to that agent. Your TinyCloud One assistants work in Chat with their own permissions.</p>}
    <dl>{rows.map(([term, value]) => <div key={term} className="flex items-baseline justify-between gap-4 border-t border-border py-2 first:border-t-0 first:pt-0">
      <dt className="shrink-0 text-muted-foreground">{term}</dt><dd className="min-w-0 break-words text-right">{value}</dd>
    </div>)}</dl>
    {!profile && <p className="text-xs text-muted-foreground">{name} has not said what it is or where it runs.</p>}
    {onOpen && <button type="button" onClick={onOpen} className="min-h-11 rounded-lg border border-border bg-background px-3 fine:min-h-10">Open conversation</button>}
  </section>;
}

/** Identifies the route into Feed, independent of the displayed author or the agent's reported platform. */
export function ConnectedAgentLabel() {
  return <span data-feed-connection className="text-muted-foreground">Connected agent</span>;
}
