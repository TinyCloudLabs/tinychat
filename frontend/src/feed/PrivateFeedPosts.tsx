import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDaysIcon, ChevronDownIcon, FileTextIcon, LockKeyholeIcon, MessagesSquareIcon, NewspaperIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import type { FeedPostCommand, FeedPostsView } from "@tinyboilerplate/core";
import { PrivateFeedByline } from "./PrivateFeedByline";
import { type NavBot, useBotsNav } from "@/bots/botsNav";
import { mainBotBridgeStore, useMainBotBridge } from "@/bots/mainBotBridge";
import { Button } from "@/components/ui/button";
import { cardClass, focusRing } from "./cardKit";
import { requestFeedPosts, type FeedPostsRequest } from "./feedPostsApi";
import { PrivateFeedConflict } from "./privateFeedRequest";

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
  approve: "Added to your private Feed.", dismiss: "Dismissed.",
  remove: "Post removed.", set_mode: "Posting rule saved.",
};
const quiet = `inline-flex min-h-11 items-center gap-1.5 rounded-lg text-sm font-medium text-muted-foreground hover:text-foreground disabled:opacity-50 ${focusRing}`;
const field = `block min-h-11 w-full min-w-0 rounded-xl border border-border bg-background px-2 text-base text-foreground ${focusRing}`;

interface Props {
  owner: string;
  request?: FeedPostsRequest;
  /** Owner-bound chat handoff. Absent without an imported meeting or Chat. */
  openMeetingDraft?: () => void;
}

export function PrivateFeedPosts(props: Props) {
  return <OwnerPosts key={props.owner} {...props} />;
}

// These are owner-only results, deliberately outside HomeFeedSource. Never merge them into
// connected cards, their ranking/telemetry, snapshots, action handlers or reply channels.
const PREP_REQUEST = "Help me prepare in this chat. Check prior meetings and related team calls for commitments, changes and an open question. Cite each source by title and date. Keep this in chat. I’m meeting with ";
const RECAP_REQUEST = "Put one private meeting recap in my Feed from my most recent saved meeting. Give the source and date, a decision or open question, and one next step. If access or evidence is missing, tell me here and stop.";

function OwnerPosts({ owner, request = requestFeedPosts, openMeetingDraft }: Props) {
  const bridge = useMainBotBridge(owner);
  const nav = useBotsNav();
  const bots = nav?.ownerDid?.toLowerCase() === owner.toLowerCase()
    ? nav.bots.filter(bot => bot.environment === "private") : [];
  const [view, setView] = useState<FeedPostsView | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [pendingRequest, setPendingRequest] = useState<"read" | "write" | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const active = useRef<{ controller: AbortController; writing: boolean } | null>(null);
  const refresh = useCallback(async (change?: FeedPostCommand) => {
    if (!owner || (active.current && (!change || active.current.writing))) return;
    active.current?.controller.abort();
    const controller = new AbortController();
    active.current = { controller, writing: !!change };
    setPendingRequest(change ? "write" : "read");
    if (change) setNotice("");
    try {
      const updated = await request(owner, controller.signal, change);
      if (controller.signal.aborted) return;
      setView(updated);
      if (!updated) {
        // A missing session or a disabled pilot must retire the previous owner's view.
        setNotice("");
        setRulesOpen(false);
        setError(change ? "Couldn’t confirm the change to your private posts." : "");
        return;
      }
      setConfirmed(true);
      setError("");
      if (change) {
        setNotice(confirmations[change.action]);
        if (change.action === "set_mode") setRulesOpen(false);
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof PrivateFeedConflict ? "This changed elsewhere. Refresh to see the latest version."
          : change ? "Couldn’t confirm the change. Refresh before trying again." : "Couldn’t refresh private posts.");
      }
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        setPendingRequest(null);
      }
    }
  }, [owner, request]);

  useEffect(() => {
    void refresh();
    return () => { active.current?.controller.abort(); active.current = null; };
  }, [refresh]);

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

  if (!view) return confirmed ? (
    <p role="alert" className="-mt-3 mb-5 text-sm">
      {error || "Private posts are unavailable."} Check that you’re signed in and refresh.{" "}
      <button type="button" className={quiet} aria-label="Refresh private posts" disabled={!!pendingRequest}
        onClick={() => void refresh()}>{pendingRequest ? "Refreshing…" : "Refresh"}</button>
    </p>
  ) : null;
  const pending = view.posts.filter(post => post.state === "pending");
  // A new recap should never be buried behind an old draft.
  const ordered = [...view.posts].sort((a, b) => (b.publishedAt ?? b.createdAt) - (a.publishedAt ?? a.createdAt));
  const visible = expanded ? ordered : ordered.slice(0, 3);
  const blocked = pendingRequest === "write" || !!error;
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
      setNotice(`You have a draft with ${primary?.name}. Finish it in Chat first.`);
      return;
    }
    bridge.setDraft(prompt);
    openMeetingDraft?.();
  }
  return (
    <section aria-label="Private posts" className="-mt-3 mb-5 min-w-0 space-y-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-x-1 px-1 text-sm sm:gap-x-3">
        <h2 className="mr-auto flex min-h-11 flex-wrap items-center gap-2 font-medium">
          <LockKeyholeIcon aria-hidden className="size-4 text-muted-foreground" />
          Private posts
          {pending.length > 0 && <span className="text-sm font-normal text-muted-foreground">{pending.length.toLocaleString()} to review</span>}
        </h2>
        <button type="button" className={quiet} aria-label="Posting rules" aria-expanded={rulesOpen} onClick={() => setRulesOpen(!rulesOpen)}>
          <SlidersHorizontalIcon aria-hidden className="size-4" /><span className="hidden sm:inline">Posting rules</span><span className="sm:hidden">Rules</span>
        </button>
        <button type="button" className={`${quiet} min-w-11 justify-center`} disabled={!!pendingRequest}
          aria-label="Refresh private posts" title="Refresh private posts" onClick={() => void refresh()}>
          <RefreshCwIcon aria-hidden className={`size-4${pendingRequest === "read" ? " motion-safe:animate-spin" : ""}`} />
        </button>
      </div>
      {error ? <p role="alert" className="text-sm">{error}</p> : notice && <p role="status" className="text-sm">{notice}</p>}
      {ordered.length >= 40 ? <p className="text-sm text-muted-foreground">All 40 spaces are full. Remove a post or dismiss a draft to make room.</p>
        : pending.length >= 12 && <p className="text-sm text-muted-foreground">12 waiting for review. Add or dismiss one to receive more suggestions.</p>}
      {rulesOpen && <PostingRules bots={bots} rules={view.rules} first={ordered[0]} blocked={blocked} save={refresh} />}
      {!hasMeetingCard && primary && openMeetingDraft && bridge?.getDraft && bridge.setDraft && !blocked && !rulesOpen && (
        <div className="flex flex-wrap items-center gap-2 px-1 pb-2 text-sm">
          <span className="w-full text-muted-foreground sm:mr-auto sm:w-auto">Start a draft in Chat with {primary.name}</span>
          <Button type="button" variant="outline" className="w-full rounded-full border-border sm:w-auto" onClick={() => draft(PREP_REQUEST)}>
            Prepare for a meeting
          </Button>
          {offerRecap && <Button type="button" variant="outline" className="w-full rounded-full border-border sm:w-auto" onClick={() => draft(RECAP_REQUEST)}>
            Recap my last meeting{review ? " for review" : " in my Feed"}
          </Button>}
        </div>
      )}
      {visible.map(post => <PrivateCard key={post.id} post={post} bot={bots.find(b => b.key === post.bot)} blocked={blocked} save={refresh} />)}
      {ordered.length > 3 && <button type="button" className={`${quiet} px-1`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show fewer" : `All ${ordered.length} private posts`}
        <ChevronDownIcon aria-hidden className={`size-4 ${expanded ? "rotate-180" : ""}`} />
      </button>}
    </section>
  );
}

// The private post contract provides a topic and plain text. A post never becomes
// an executable approval, a link or a choice because of words in its title or body.
const readingFormats = {
  meeting: { label: "Meeting", icon: CalendarDaysIcon, layout: "mt-4 border-s-[3px] border-primary/35 ps-4" },
  conversation: { label: "Conversation", icon: MessagesSquareIcon, layout: "mt-3 rounded-2xl rounded-ss-sm bg-muted/60 px-4 py-3 sm:ms-[68px]" },
  article: { label: "Article", icon: NewspaperIcon, layout: "mt-4 border-t border-border pt-4" },
  other: { label: "Note", icon: FileTextIcon, layout: "mt-3" },
} as const;

function PrivateCard({ post, bot, blocked, save }: { post: Post; bot?: NavBot; blocked: boolean; save: Save }) {
  const [confirm, setConfirm] = useState(false);
  const [reading, setReading] = useState(false);
  const pending = post.state === "pending";
  const { label, icon: TopicIcon, layout } = readingFormats[post.topic];
  // A long recap should leave room for the rest of the Feed. Never approve a truncated draft.
  const body = post.body.replace(/\r\n?/g, "\n");
  const preview = Array.from(body.split("\n", 6).join("\n")).slice(0, 420).join("");
  const clipped = !reading && preview !== body;
  const date = new Date(post.publishedAt ?? post.createdAt);
  return (
    <article aria-label={post.title} data-private-topic={post.topic} className={cardClass}>
      <PrivateFeedByline bot={bot} kind={pending ? "For review" : post.intent === "suggest" ? "Suggestion" : "Private post"}>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground sm:ms-auto">
          <TopicIcon aria-hidden className="size-4 shrink-0" />{label}
        </span>
      </PrivateFeedByline>
      <div className={layout}>
        <h3 dir="auto" className={`leading-snug ${post.topic === "article" ? "font-display text-2xl font-medium" : "text-lg font-semibold"}`}>{post.title}</h3>
        <p dir="auto" className="mt-1.5 max-w-prose whitespace-pre-wrap text-base leading-relaxed">{clipped ? `${preview}…` : body}</p>
        {preview !== body && <button type="button" className={quiet} aria-expanded={reading} onClick={() => setReading(!reading)}>
          {reading ? "Show less" : pending ? "Read full draft" : "Read full post"}
        </button>}
      </div>
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${pending || confirm ? "mt-4 border-t border-border pt-2" : "mt-1 -mb-2"}`}>
        <span className="mr-auto text-sm text-muted-foreground">
          <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
          {pending ? <span className="mt-1 block">Adds this post to your private Feed only.</span> : " · Only you"}
        </span>
        {pending ? <div className="ml-auto flex flex-wrap items-center gap-x-4">
          <button type="button" className={quiet} disabled={blocked} onClick={() => save({ action: "dismiss", id: post.id })}>Dismiss</button>
          {!clipped && <Button type="button" className="min-h-11 rounded-full px-5" disabled={blocked} onClick={() => save({ action: "approve", id: post.id })}>
            Add to Feed
          </Button>}
        </div> : confirm ? <>
          <span>Remove this card from your private Feed?</span>
          <button type="button" className={quiet} onClick={() => setConfirm(false)}>Keep</button>
          <button type="button" className={`${quiet} text-destructive`} disabled={blocked} onClick={() => save({ action: "remove", id: post.id })}>Remove post</button>
        </> : (
          <button type="button" className={quiet} disabled={blocked} onClick={() => setConfirm(true)}>Dismiss</button>
        )}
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
