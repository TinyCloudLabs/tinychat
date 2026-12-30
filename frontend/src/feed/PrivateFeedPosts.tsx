import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CalendarDaysIcon, ChevronDownIcon, FileTextIcon, MessagesSquareIcon, NewspaperIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import type { FeedPostCommand, FeedPostsView } from "@tinyboilerplate/core";
import { TCAP_CARD_UNDO_SECONDS } from "@tinyboilerplate/core/tcap";
import { PrivateFeedByline } from "./PrivateFeedByline";
import { type NavBot, useBotsNav } from "@/bots/botsNav";
import { mainBotBridgeStore, useMainBotBridge } from "@/bots/mainBotBridge";
import { Button } from "@/components/ui/button";
import { cardClass, focusRing } from "./cardKit";
import { splitPyramidBody } from "./pyramidCard";
import { requestFeedPosts, type FeedPostsRequest } from "./feedPostsApi";
import { PrivateFeedConflict } from "./privateFeedRequest";
import { SendPills } from "./SendPills";
import { useUndoBar } from "./UndoBar";

type Post = FeedPostsView["posts"][number];
type Rule = Omit<Extract<FeedPostCommand, { action: "set_mode" }>, "action">;
type Save = (change: FeedPostCommand) => void;

const topics = {
  meeting: "Meeting briefs and recaps", conversation: "Conversation summaries", article: "Articles", other: "Other",
};
const modes = {
  direct: ["Show in my Feed", "Show requested cards and relevant suggestions right away. Only you can see them."],
  auto: ["Review suggestions", "Show requested cards right away. Hold suggestions for review."],
  ask: ["Review everything", "Hold all cards until you add them."],
  proactive: ["Suggest for review", "Invite ideas during chat. Hold all cards for review."],
  off: ["Off", "Stop new posts and suggestions in this category."],
};
const confirmations = {
  approve: "Added to Updates.", dismiss: "Dismissed.",
  remove: "Post removed.", set_mode: "Posting rule saved.",
};
const REPORT_SECTIONS = [
  { key: "why", label: "Why" },
  { key: "found", label: "Found" },
  { key: "meaning", label: "Meaning" },
  { key: "nextStep", label: "Suggested next step" },
] as const;
const quiet = `inline-flex min-h-11 items-center gap-1.5 rounded-lg text-sm font-medium text-muted-foreground hover:text-foreground disabled:opacity-50 ${focusRing}`;
const field = `block min-h-11 w-full min-w-0 rounded-xl border border-border bg-background px-2 text-base text-foreground ${focusRing}`;

// The list can interleave these rendered posts by time. Their contents and commands
// stay out of connected-agent stores, ranking, telemetry and reply channels.
export interface PrivateFeedLayout {
  controls: ReactNode;
  published: readonly { id: string; publishedAt: number; node: ReactNode; condensed?: ReactNode }[];
  loading?: boolean;
}

interface Props {
  owner: string;
  request?: FeedPostsRequest;
  children?: (layout: PrivateFeedLayout) => ReactNode;
  /** Owner-bound chat handoff. Absent without an imported meeting or Chat. */
  openMeetingDraft?: () => void;
  /** Enables 6-second Undo for Dismiss/Remove on all private cards (always on for 4-part Report Cards). */
  undoDismiss?: boolean;
}

export function PrivateFeedPosts(props: Props) {
  return <OwnerPosts key={props.owner} {...props} />;
}

const PREP_REQUEST = "Help me prepare in this chat. Check prior meetings and related team calls for commitments, changes and an open question. Cite each source by title and date. Keep this in chat. I’m meeting with ";
const RECAP_REQUEST = "Put one private meeting recap in my Feed from my most recent saved meeting. Give the source and date, a decision or open question, and one next step. If access or evidence is missing, tell me here and stop.";

function OwnerPosts({ owner, request = requestFeedPosts, openMeetingDraft, undoDismiss = false, children }: Props) {
  const bridge = useMainBotBridge(owner);
  const nav = useBotsNav();
  const bots = nav?.ownerDid?.toLowerCase() === owner.toLowerCase()
    ? nav.bots.filter(bot => bot.environment === "private") : [];
  const [view, setView] = useState<FeedPostsView | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [pendingRequest, setPendingRequest] = useState<"read" | "write" | null>(owner ? "read" : null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [undoActive, setUndoActive] = useState(false);
  const mounted = useRef(true);
  const active = useRef<{ controller: AbortController; writing: boolean; detached: boolean } | null>(null);
  const writeQueue = useRef<Array<{ change: FeedPostCommand; detached: boolean; resolve: () => void }>>([]);

  const runRequest = useCallback(async (change?: FeedPostCommand, detached = false): Promise<void> => {
    if (!owner) return;
    if (!change) {
      if (active.current) return;
    } else if (active.current?.writing) {
      await new Promise<void>(resolve => {
        writeQueue.current.push({ change, detached, resolve });
      });
      return;
    } else {
      active.current?.controller.abort();
    }
    const controller = new AbortController();
    active.current = { controller, writing: !!change, detached };
    if (mounted.current) {
      setPendingRequest(change ? "write" : "read");
      if (change) setNotice("");
    }
    let sessionLost = false;
    try {
      const updated = await request(owner, controller.signal, change);
      if (controller.signal.aborted) return;
      if (!updated) {
        sessionLost = true;
        if (mounted.current) {
          setView(null);
          setReviewOpen(false);
          // A missing session or a disabled pilot must retire the previous owner's view.
          setNotice("");
          setRulesOpen(false);
          setUndoActive(false);
          setError(change ? "Couldn’t confirm the change to your private posts." : "");
        }
        return;
      }
      if (!mounted.current) return;
      setView(updated);
      if (!updated.posts.some(post => post.state === "pending")) setReviewOpen(false);
      setConfirmed(true);
      setError("");
      if (change) {
        setNotice(confirmations[change.action]);
        if (change.action === "set_mode") setRulesOpen(false);
      }
    } catch (reason) {
      if (mounted.current && !controller.signal.aborted) {
        setError(reason instanceof PrivateFeedConflict ? "This changed elsewhere. Refresh to see the latest version."
          : change ? "Couldn’t confirm the change. Refresh before trying again." : "Couldn’t refresh private posts.");
      }
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        if (sessionLost) {
          for (const queued of writeQueue.current.splice(0)) queued.resolve();
          if (mounted.current) setPendingRequest(null);
        } else {
          let next = writeQueue.current.shift();
          while (next && !mounted.current && !next.detached) {
            next.resolve();
            next = writeQueue.current.shift();
          }
          if (next) {
            const item = next;
            void runRequest(item.change, item.detached).finally(item.resolve);
          } else if (mounted.current) {
            setPendingRequest(null);
          }
        }
      }
    }
  }, [owner, request]);

  const refresh = useCallback((change?: FeedPostCommand) => runRequest(change, false), [runRequest]);
  const commitUndo = useCallback((change: FeedPostCommand) => runRequest(change, true), [runRequest]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
      if (active.current && !active.current.detached) {
        active.current.controller.abort();
        active.current = null;
      }
    };
  }, [refresh]);

  const undoBar = useUndoBar((message) => {
    if (mounted.current) setError(message);
  }, undefined, { undoSeconds: TCAP_CARD_UNDO_SECONDS });

  const dismissWithUndo = useCallback((target: Post) => {
    const action = target.state === "pending" ? "dismiss" : "remove";
    setUndoActive(true);
    setNotice("");
    undoBar.push({
      key: target.id,
      text: action === "dismiss" ? "About to dismiss" : "About to remove post",
      announce: action === "dismiss"
        ? `About to dismiss this card. Undo is available for up to ${TCAP_CARD_UNDO_SECONDS} seconds.`
        : `About to remove this post. Undo is available for up to ${TCAP_CARD_UNDO_SECONDS} seconds.`,
      sendNow: true,
      commit: () => commitUndo({ action, id: target.id }),
    });
  }, [commitUndo, undoBar]);

  // Coming back from bot chat can happen in the same tab, without a window focus change.
  const inChat = Boolean(nav?.chatShown);
  const wasInChat = useRef(inChat);
  useEffect(() => {
    if (wasInChat.current && !inChat && (view || error)) void refresh();
    wasInChat.current = inChat;
  }, [inChat, view, error, refresh]);
  useEffect(() => {
    if ((!view && !error) || inChat) return;
    const visible = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("online", visible);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("online", visible);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [view, error, inChat, refresh]);

  if (!view) {
    const controls = confirmed ? (
      <p role="alert" className="text-sm">
        {error || "Posts are unavailable."} Check that you’re signed in and refresh.{" "}
        <button type="button" className={quiet} aria-label="Refresh private posts" disabled={!!pendingRequest}
          onClick={() => void refresh()}>{pendingRequest ? "Refreshing…" : "Refresh"}</button>
      </p>
    ) : null;
    return children ? children({ controls, published: [], loading: !!pendingRequest }) : controls;
  }
  const ordered = [...view.posts].sort((a, b) => (b.publishedAt ?? b.createdAt) - (a.publishedAt ?? a.createdAt));
  const visibleOrdered = ordered.filter(post => !undoBar.hidden(post.id));
  const pending = visibleOrdered.filter(post => post.state === "pending");
  const blocked = pendingRequest === "write" || !!error;
  const card = (post: Post, condensed = false) => (
    <PrivateCard
      key={condensed ? `compact:${post.id}` : post.id}
      post={post}
      bot={bots.find(b => b.key === post.bot)}
      condensed={condensed}
      blocked={blocked}
      save={refresh}
      onUndoDismiss={undoDismiss || Boolean(post.report) ? dismissWithUndo : undefined}
    />
  );
  const published = visibleOrdered.flatMap(post => post.state === "published" && post.publishedAt !== null
    ? [{ id: post.id, publishedAt: post.publishedAt, node: card(post), condensed: card(post, true) }] : []);
  const primary = bots.find(bot => bot.key === "main");
  const mode = view.rules.find(rule => rule.bot === "main" && rule.topic === "meeting")?.mode ?? "direct";
  const review = mode === "ask" || mode === "proactive";
  const offerRecap = mode !== "off" && ordered.length < 40 && (!review || pending.length < 12);
  const hasMeetingCard = ordered.some(post => post.bot === "main" && post.topic === "meeting");
  // Only fill the owner's mounted private composer. Never enqueue a send, select an
  // outside agent, or overwrite work that was in progress in Chat or on Home.
  function draft(prompt: string) {
    if (!bridge?.getDraft || !bridge.setDraft || bridge !== mainBotBridgeStore.snapshot()) return;
    if (bridge.getDraft()) {
      setNotice(`You have an unsent message for ${primary?.name}. Finish it in Chat first.`);
      return;
    }
    bridge.setDraft(prompt);
    openMeetingDraft?.();
  }
  const controls = (
    <div className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-end gap-x-2 px-1 text-sm sm:gap-x-3">
        {pending.length > 0 && <button type="button" className={`${quiet} mr-auto text-foreground`}
          aria-expanded={reviewOpen} onClick={() => setReviewOpen(!reviewOpen)}>
          Review {pending.length.toLocaleString()} {pending.length === 1 ? "post" : "posts"}
          <ChevronDownIcon aria-hidden className={`size-4 ${reviewOpen ? "rotate-180" : ""}`} />
        </button>}
        <button type="button" className={quiet} aria-label="Posting rules" aria-expanded={rulesOpen} onClick={() => setRulesOpen(!rulesOpen)}>
          <SlidersHorizontalIcon aria-hidden className="size-4" /><span className="hidden sm:inline">Posting rules</span><span className="sm:hidden">Rules</span>
        </button>
        <button type="button" className={`${quiet} min-w-11 justify-center`} disabled={!!pendingRequest}
          aria-label="Refresh private posts" title="Refresh private posts" onClick={() => void refresh()}>
          <RefreshCwIcon aria-hidden className={`size-4${pendingRequest === "read" ? " motion-safe:animate-spin" : ""}`} />
        </button>
      </div>
      {error ? <p role="alert" className="text-sm">{error}</p> : notice && <p role="status" className="text-sm">{notice}</p>}
      {ordered.length >= 40 ? <p className="text-sm text-muted-foreground">All 40 spaces are full. Remove or dismiss a post to make room.</p>
        : pending.length >= 12 && <p className="text-sm text-muted-foreground">12 waiting for review. Add or dismiss one to receive more suggestions.</p>}
      {rulesOpen && <PostingRules bots={bots} rules={view.rules} first={ordered[0]} blocked={blocked} save={refresh} />}
      {reviewOpen && pending.length > 0 && <section aria-label="Posts for review" className="grid gap-3">
        {pending.map(post => card(post))}
      </section>}
      {!hasMeetingCard && primary && openMeetingDraft && bridge?.getDraft && bridge.setDraft && !blocked && !rulesOpen && !reviewOpen && (
        <div className="flex flex-wrap items-center gap-2 px-1 pb-2 text-sm">
          <span className="w-full text-muted-foreground sm:mr-auto sm:w-auto">Review your request in Chat with {primary.name}</span>
          <Button type="button" variant="outline" className="w-full rounded-full border-border sm:w-auto" onClick={() => draft(PREP_REQUEST)}>
            Prepare for a meeting
          </Button>
          {offerRecap && <Button type="button" variant="outline" className="w-full rounded-full border-border sm:w-auto" onClick={() => draft(RECAP_REQUEST)}>
            Recap my last meeting{review ? " for review" : " in my Feed"}
          </Button>}
        </div>
      )}
    </div>
  );
  const body = children ? children({ controls, published }) : <>{controls}{published.map(post => post.node)}</>;
  return undoActive ? <>{body}<SendPills items={undoBar.pills} /></> : body;
}

// The private post contract provides a topic and plain text. A post never becomes
// an executable approval, a link or a choice because of words in its title or body.
const readingFormats = {
  meeting: { label: "Meeting", icon: CalendarDaysIcon, layout: "mt-4 border-s-[3px] border-primary/35 ps-4" },
  conversation: { label: "Conversation", icon: MessagesSquareIcon, layout: "mt-3 rounded-2xl rounded-ss-sm bg-muted/60 px-4 py-3 sm:ms-[68px]" },
  article: { label: "Article", icon: NewspaperIcon, layout: "mt-4 border-t border-border pt-4" },
  other: { label: "Note", icon: FileTextIcon, layout: "mt-3" },
} as const;

function PrivateCard({
  post,
  bot,
  blocked,
  save,
  condensed,
  onUndoDismiss,
}: {
  post: Post;
  bot?: NavBot;
  blocked: boolean;
  save: Save;
  condensed: boolean;
  onUndoDismiss?: (post: Post) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [reading, setReading] = useState(false);
  const details = useId();
  const pending = post.state === "pending";
  const { label, icon: TopicIcon, layout } = readingFormats[post.topic];
  // Pyramid preview: keep non-condensed cards glanceable (point -> supporting facts) and unfold on tap.
  // Never approve a truncated draft.
  const body = post.body.replace(/\r\n?/g, "\n");
  const split = condensed ? null : splitPyramidBody(body, { title: post.title });
  const pyramidTrimmed = Boolean(split?.more);
  const rawPreview = condensed ? body : (pyramidTrimmed ? split!.visible : Array.from(body.split("\n", 6).join("\n")).slice(0, 420).join(""));
  const hasMore = !condensed && (pyramidTrimmed || rawPreview !== body);
  const clipped = !reading && hasMore;
  const date = new Date(post.publishedAt ?? post.createdAt);
  const byline = (
    <PrivateFeedByline bot={bot} compact={condensed} kind={pending ? "For review" : undefined}>
      <span className={`inline-flex items-center gap-1.5 text-muted-foreground ${condensed ? "" : "sm:ms-auto"}`}>
        <TopicIcon aria-hidden className="size-4 shrink-0" />{label}
      </span>
      {condensed && <span dir="auto" className={`mt-0.5 basis-full text-[15.5px] font-medium leading-[22px] ${reading ? "" : "line-clamp-2"}`}>{post.title}</span>}
    </PrivateFeedByline>
  );
  return (
    <article aria-label={post.title} data-private-topic={post.topic}
      className={condensed ? "min-w-0 rounded-2xl bg-card text-card-foreground shadow-[inset_0_0_0_1px_hsl(var(--border))] [overflow-wrap:anywhere]" : cardClass}>
      {condensed ? <h3>
        <button type="button" data-personal-open="" aria-expanded={reading} aria-controls={details}
          className="flex min-h-11 w-full items-center gap-2 rounded-2xl p-3 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => { setConfirm(false); setReading(!reading); }}>
          {byline}
          <span className="sr-only">{reading ? "Show less" : "Read full post"}</span>
          <ChevronDownIcon aria-hidden className={`size-4 shrink-0 text-muted-foreground ${reading ? "rotate-180" : ""}`} />
        </button>
      </h3> : byline}
      <div id={details} hidden={condensed && !reading} className={condensed ? "px-4 pb-3" : undefined}>
        {(!condensed || reading) && <>
          <div className={layout}>
            {!condensed && <h3 dir="auto" className={`leading-snug ${post.topic === "article" ? "font-display text-2xl font-medium" : "text-lg font-semibold"}`}>{post.title}</h3>}
            <p dir="auto" className="mt-1.5 max-w-prose whitespace-pre-wrap text-base leading-relaxed">{clipped ? `${rawPreview}…` : body}</p>
            {post.report && !clipped && (
              <dl data-private-report="" className="mt-3 space-y-2.5 rounded-xl border border-border/80 bg-muted/35 p-3.5 text-sm">
                {REPORT_SECTIONS.map(({ key, label }) => (
                  <div key={key} data-report-part={key}>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</dt>
                    <dd dir="auto" className="mt-0.5 max-w-prose whitespace-pre-wrap text-base leading-relaxed text-foreground">
                      {post.report![key]}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {hasMore && <button type="button" className={quiet} aria-expanded={reading} onClick={() => setReading(!reading)}>
              {reading ? "Show less" : "Read full post"}
            </button>}
          </div>
          <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${pending || confirm ? "mt-4 border-t border-border pt-2" : "mt-1 -mb-2"}`}>
            <span className="mr-auto text-sm text-muted-foreground">
              <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
              {pending && <span className="mt-1 block">Only you can see this post in your Feed.</span>}
            </span>
            {pending ? <div className="ml-auto flex flex-wrap items-center gap-x-4">
              <button
                type="button"
                className={quiet}
                disabled={blocked}
                onClick={() => onUndoDismiss ? onUndoDismiss(post) : save({ action: "dismiss", id: post.id })}
              >
                Dismiss
              </button>
              {!clipped && <Button type="button" className="min-h-11 rounded-full px-5" disabled={blocked} onClick={() => save({ action: "approve", id: post.id })}>
                Add to Feed
              </Button>}
            </div> : onUndoDismiss ? (
              <button type="button" className={quiet} disabled={blocked} onClick={() => onUndoDismiss(post)}>Dismiss</button>
            ) : confirm ? <>
              <span>Remove this post from your Feed?</span>
              <button type="button" className={quiet} onClick={() => setConfirm(false)}>Keep</button>
              <button type="button" className={`${quiet} text-destructive`} disabled={blocked} onClick={() => save({ action: "remove", id: post.id })}>Remove post</button>
            </> : (
              <button type="button" className={quiet} disabled={blocked} onClick={() => setConfirm(true)}>Dismiss</button>
            )}
          </div>
        </>}
      </div>
    </article>
  );
}

function PostingRules({ bots, rules, first, blocked, save }: {
  bots: NavBot[]; rules: Rule[]; first?: Post; blocked: boolean; save: Save;
}) {
  const [agent, setAgent] = useState(() => bots.some(bot => bot.key === first?.bot) ? first!.bot : bots[0]?.key);
  const [topic, setTopic] = useState<Rule["topic"]>(first?.topic ?? "meeting");
  const current = bots.find(bot => bot.key === agent);
  const modeFor = (key: string) => rules.find(rule => rule.bot === agent && rule.topic === key)?.mode ?? "direct";

  return (
    <div className={`${cardClass} space-y-4`}>
      <p className="text-base">Choose what each TinyCloud One assistant can post here. Connected agents can’t read these posts.</p>
      {!bots.length ? <p className="text-sm text-muted-foreground">Open Chat to load your private assistants.</p> : <>
        <div className="grid min-w-0 gap-3 text-sm font-medium sm:grid-cols-2">
          <label className="min-w-0 space-y-1"><span>Assistant</span>
            <select className={field} aria-label="Assistant" disabled={blocked} value={current?.key ?? ""} onChange={event => setAgent(event.target.value)}>
              {!current && <option value="" disabled>Choose an assistant</option>}
              {bots.map(bot => <option key={bot.key} value={bot.key}>{bot.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 space-y-1"><span>Category</span>
            <select className={field} aria-label="Category" disabled={blocked || !current} value={topic} onChange={event => setTopic(event.target.value as Rule["topic"])}>
              {Object.entries(topics).map(([key, title]) =>
                <option key={key} value={key}>{title} · {modes[modeFor(key)][0]}</option>)}
            </select>
          </label>
        </div>
        {current && <ModeEditor key={`${agent}-${topic}-${modeFor(topic)}`}
          value={{ bot: current.key, topic, mode: modeFor(topic) }} blocked={blocked} save={save} />}
      </>}
    </div>
  );
}

function ModeEditor({ value, blocked, save }: { value: Rule; blocked: boolean; save: Save }) {
  const [mode, setMode] = useState(value.mode);
  return (
    <fieldset className="min-w-0" disabled={blocked}>
      <legend className="sr-only">Posting mode</legend>
      {(Object.keys(modes) as Rule["mode"][]).map(key => (
        <label key={key} className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
          <input type="radio" name="private-post-mode" checked={key === mode} onChange={() => setMode(key)}
            className="mt-1 size-4 shrink-0 accent-foreground" />
          <span className="min-w-0">
            <span className="block font-medium">{modes[key][0]}</span>
            <span className="block text-sm leading-relaxed text-muted-foreground">{modes[key][1]}</span>
          </span>
        </label>
      ))}
      <p className="mt-2 text-sm text-muted-foreground">The assistant chooses the category. Showing a card never approves an action, shares your data or starts a schedule.</p>
      <div className="mt-4 flex justify-end">
        <Button type="button" className="min-h-11 rounded-full px-5" disabled={blocked || mode === value.mode}
          onClick={() => save({ action: "set_mode", ...value, mode })}>Save rule</Button>
      </div>
    </fieldset>
  );
}
