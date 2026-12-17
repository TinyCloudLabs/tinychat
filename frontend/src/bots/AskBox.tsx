// Home's "What do you want done?" box (layout C on the mockups branch): shows the active agent chip
// (defaults to @TrustBot; clicking switches between TrustBot, sibling bots, and connected Feed agents
// like your onboarded Feed Operator, or opens TrustBot's chat when no other agents are connected).
import { useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUpIcon, CalendarClockIcon, CheckIcon, ChevronDownIcon } from "lucide-react";

import { FeedTaskComposer } from "@/feed/feedTaskComposer";
import { AgentMark } from "@/feed/AgentMark";
import { cn } from "@/lib/utils";
import { BotAvatar, MAIN_BOT } from "./BotAvatar";
import { BOTS_STRINGS } from "./botsStrings";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";

/** The service takes messages of 1 to 8,000 characters. */
export const MAX_MESSAGE_LENGTH = 8000;

export interface AskAgentOption {
  id: string;
  kind: "bot" | "feed";
  label: string;
  handle: string;
  /** Optional subtle badge (e.g. "Active" for the user's connected Feed Agent). */
  badge?: string;
  /** Hosted bot avatar spec when kind === "bot". */
  bot?: ComponentProps<typeof BotAvatar>["bot"];
  /** Feed agent key for AgentMark when kind === "feed". */
  agentKey?: string;
}

export function SendButton({ label, disabled }: { label: string; disabled: boolean }) {
  return (
    <button
      type="submit"
      aria-label={label}
      disabled={disabled}
      className={cn(
        "tap-transparent flex size-[var(--tc-control-height)] shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        disabled ? "bg-surface-2 text-muted-foreground" : "bg-primary text-primary-foreground",
      )}
    >
      <ArrowUpIcon aria-hidden className="size-5" />
    </button>
  );
}

/** Enter sends; Shift+Enter (or an IME composing) adds a line. */
export function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>, send: () => void) {
  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  send();
}

/** A draft and its send: trimmed, never empty, and not while `blocked`. */
export function useDraft(
  onSend: (text: string) => void,
  blocked: boolean,
  controlled?: { draft?: string; onDraftChange?: (text: string) => void; clearOnSend?: boolean },
) {
  const [localDraft, setLocalDraft] = useState("");
  const draft = controlled?.draft !== undefined ? controlled.draft : localDraft;
  const onDraftChange = controlled?.onDraftChange;
  const setDraft = useCallback((next: string) => {
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
  }, [onDraftChange]);
  // Typed words live only in this page: a held tinycloud.chat page does not move under them (originMove.ts).
  useOriginMoveDeferral(draft.trim() !== "");
  const ready = !blocked && draft.trim().length > 0;
  const send = () => {
    if (!ready) return;
    onSend(draft.trim());
    if (controlled?.clearOnSend !== false) setDraft("");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    send();
  };
  return { draft, setDraft, ready, send, submit };
}

interface AskBoxProps {
  /** Target agent is busy sending/answering: sending waits until the turn finishes. */
  working: boolean;
  onSend: (text: string) => void;
  onOpenMain: () => void;
  draft?: string;
  onDraftChange?: (text: string) => void;
  /** Feed agents clear only the submitted draft after delivery is confirmed. */
  clearOnSend?: boolean;
  /** Optional selectable agents (bots + connected Feed agents). When > 1, clicking the chip opens a picker. */
  agents?: readonly AskAgentOption[];
  selectedAgentId?: string;
  onSelectAgent?: (id: string) => void;
  /** Optional status feedback shown inline below the box after posting to a Feed agent. */
  statusNotice?: { tone: "ok" | "error"; text: string } | null;
}

export function AskBox({
  working,
  onSend,
  onOpenMain,
  draft: controlledDraft,
  onDraftChange,
  clearOnSend,
  agents,
  selectedAgentId,
  onSelectAgent,
  statusNotice = null,
}: AskBoxProps) {
  const { draft, setDraft, ready, send, submit } = useDraft(onSend, working, { draft: controlledDraft, onDraftChange, clearOnSend });
  const copyToSchedule = useContext(FeedTaskComposer);
  const [menuOpen, setMenuOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  const hasPicker = Boolean(agents && agents.length > 1 && onSelectAgent);
  const activeAgent = hasPicker
    ? agents!.find((candidate) => candidate.id === selectedAgentId) ?? agents![0]!
    : null;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const placeholder =
    activeAgent && activeAgent.kind === "feed"
      ? `Message ${activeAgent.handle}…`
      : BOTS_STRINGS.ask;

  const feedOptions = hasPicker ? agents!.filter((a) => a.kind === "feed") : [];
  const botOptions = hasPicker ? agents!.filter((a) => a.kind === "bot") : [];

  return (
    <div className="mb-6">
      <form
        onSubmit={submit}
        data-bots-ask=""
        className="rounded-3xl border border-border bg-card p-3 pl-5 focus-within:ring-2 focus-within:ring-ring"
      >
        <label className="block">
          <span className="sr-only">{placeholder}</span>
          <textarea
            key={selectedAgentId}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => sendOnEnter(event, send)}
            placeholder={placeholder}
            maxLength={MAX_MESSAGE_LENGTH}
            rows={2}
            className="block min-h-[4.5rem] w-full resize-none bg-transparent pt-2 text-headline font-normal text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </label>
        <div className="-ml-2 flex items-center gap-2">
          {hasPicker && activeAgent ? (
            <div ref={pickerRef} className="relative min-w-0">
              <button
                type="button"
                data-ask-agent-picker=""
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={`Select agent (currently ${activeAgent.handle})`}
                onClick={() => setMenuOpen((open) => !open)}
                className="tap-transparent flex h-[var(--tc-control-height)] max-w-full shrink-0 items-center gap-1.5 rounded-full bg-surface-2 pl-1.5 pr-2.5 text-meta font-medium text-foreground ring-1 ring-inset ring-border transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {activeAgent.kind === "bot" ? (
                  <BotAvatar bot={activeAgent.bot ?? MAIN_BOT} size={30} decorative />
                ) : (
                  <AgentMark agentKey={activeAgent.agentKey ?? activeAgent.id} name={activeAgent.label} small />
                )}
                <span className="max-w-[11rem] truncate">{activeAgent.handle}</span>
                <ChevronDownIcon
                  aria-hidden
                  className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", menuOpen && "rotate-180")}
                />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  aria-label="Choose an agent to message"
                  data-ask-agent-menu=""
                  className="absolute left-0 top-full z-30 mt-2 w-64 rounded-2xl border border-border bg-popover p-1.5 text-popover-foreground shadow-float"
                >
                  {feedOptions.length > 0 && (
                    <div className="mb-1">
                      <p className="px-2.5 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                        Your agents
                      </p>
                      {feedOptions.map((option) => {
                        const selected = option.id === activeAgent.id;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            data-ask-agent-option={option.id}
                            onClick={() => {
                              onSelectAgent!(option.id);
                              setMenuOpen(false);
                            }}
                            className="flex min-h-10 w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[13.5px] transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <AgentMark agentKey={option.agentKey ?? option.id} name={option.label} small />
                            <span className="min-w-0 flex-1 truncate font-medium">{option.handle}</span>
                            {option.badge && (
                              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                                {option.badge}
                              </span>
                            )}
                            {selected && <CheckIcon aria-hidden className="size-4 shrink-0 text-foreground" />}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {botOptions.length > 0 && (
                    <div className={feedOptions.length > 0 ? "border-t border-border pt-1" : undefined}>
                      <p className="px-2.5 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                        Private bots
                      </p>
                      {botOptions.map((option) => {
                        const selected = option.id === activeAgent.id;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            data-ask-agent-option={option.id}
                            onClick={() => {
                              onSelectAgent!(option.id);
                              setMenuOpen(false);
                            }}
                            className="flex min-h-10 w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[13.5px] transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <BotAvatar bot={option.bot ?? MAIN_BOT} size={28} decorative />
                            <span className="min-w-0 flex-1 truncate font-medium">{option.handle}</span>
                            {selected && <CheckIcon aria-hidden className="size-4 shrink-0 text-foreground" />}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="mt-1 border-t border-border pt-1">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenMain();
                      }}
                      className="flex min-h-9 w-full items-center rounded-xl px-2.5 text-left text-[12.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Open {BOTS_STRINGS.mainHandle} chat
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={onOpenMain}
              aria-label={BOTS_STRINGS.openMain}
              className="tap-transparent flex h-[var(--tc-control-height)] shrink-0 items-center gap-1.5 rounded-full bg-surface-2 pl-1.5 pr-3 text-meta font-medium text-foreground ring-1 ring-inset ring-border transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BotAvatar bot={MAIN_BOT} size={30} decorative />
              <span>{BOTS_STRINGS.mainHandle}</span>
            </button>
          )}
          <span className="ml-auto" />
          {copyToSchedule && selectedAgentId === "bot:main" && draft.trim() && (
            <button type="button" aria-label="Copy this draft to a scheduled brief" title="Schedule a brief"
              onClick={() => copyToSchedule(draft)}
              className="flex size-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:w-auto sm:px-3">
              <CalendarClockIcon aria-hidden className="size-5" />
              <span className="hidden sm:inline">Use draft for brief</span>
            </button>
          )}
          <SendButton label={BOTS_STRINGS.send} disabled={!ready} />
        </div>
      </form>
      {statusNotice && (
        <p
          role="status"
          data-ask-status={statusNotice.tone}
          className={cn(
            "mt-2 px-3 text-[12.5px]",
            statusNotice.tone === "error" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {statusNotice.text}
        </p>
      )}
    </div>
  );
}
