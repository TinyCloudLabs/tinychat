import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type JSX, type ReactNode } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import type { SessionStore } from "@tinyboilerplate/client";
import type { FeedSource } from "@tinycloud/sdk-services/feed";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { isHttpsUrl } from "@tinyboilerplate/core/feed/sitrep";
import { CardBody, cardClass, CardTextContext, cardTime, chipClass, COMMENT_COPY, focusRing, InlineText, PyramidBody, quietClass } from "./cardKit";
import { isDuplicateSummary } from "./pyramidCard";
import { MessageCircleIcon } from "lucide-react";
import { homeFeedSourceFor } from "./feedStore";
import { HomeFeedEntries, type AdaptiveFeedConfig } from "./HomeFeedEntries";
import { connectorFeedSummary } from "./connectorFeedStatus";
import { adaptiveFeedEnabled } from "./adaptive/flag";
import {
  checkFeedOperatorReady,
  listRegisteredFeedAgents,
  readCourierHandshake,
  saveCourierHandshake,
  saveFeedOnboardingBrief,
  sendDirectMessageToFeedAgent,
  syncOnboardingBriefToAgents,
  type RegisteredFeedAgent,
} from "./adaptive/operatorStore";
import { isFeedPolicyClearPending, syncFeedPolicy } from "./adaptive/store";
import { useFeedPolicy } from "./adaptive/useFeedPolicy";
import type { FeedOperatorStatus } from "./adaptive/types";
import { botPath } from "@/bots/botPath";
import { mainBotBridgeStore, useMainBotBridge } from "@/bots/mainBotBridge";
import { botsNavStore, useBotsNav, type BotsNavState } from "@/bots/botsNav";
import { FeedTasks } from "./FeedTasks";
import { PrivateFeedPosts, type PrivateFeedLayout } from "./PrivateFeedPosts";
import { PersonalRequestsProvider } from "./PersonalRequests";
import { FailedRecordingBanner } from "./FailedRecordingBanner";
import { useFeedCardLink, type FeedCardLink } from "./feedCardLink";
import type { HomeFeedSource } from "./feedStoreTypes";
import { selectFeed, type FeedCard } from "./feedData";
import { FEED_SKILL_URL, FEED_STRINGS } from "./strings";
import { AgentDetails, AgentMark, ConnectedAgentLabel, PlatformName, type AgentProfile } from "./AgentMark";
import { syncCardMd, type CardMdAgent } from "./cardMd";
import {
  clearFeedSyncCheckedAt,
  feedSyncCheckAccount,
  feedSyncCheckKey,
  markFeedSyncCheckedInMemory,
  readFeedSyncCheckedAt,
  writeFeedSyncCheckedAt,
} from "../lib/feedSyncCheck";
import { inBackground } from "../lib/localFirst/requestLanes";
import { readBackgroundDrainRecord, subscribeBackgroundDrainRecord } from "@/chat/backgroundDrainRecord";
import { CONNECTORS } from "@/lib/connectors/registry";
import type { ConnectorConnection } from "@/lib/connectors/types";
import {
  deleteVaultFile,
  listVaultFiles,
  uploadVaultFile,
  type VaultUploadedFileMeta,
  type VaultUploadedFileRecord,
} from "@/lib/vaultFiles/vaultFileStore";
import { PATHS } from "@/shell/routes";
import { ArrivalBadge, CourierMark, StatusMark, TypeLabel } from "./CompactCard";
import type { ArrivalKind } from "./sessionOrder";
import { ShortTime } from "./ShortTime";
import { FeedLink, LinkSheetHost } from "./FeedLink";

// Home's ask box, Main's chat and its question cards are a chunk of their own (TC-2882).
let homeAskBoxChunk: Promise<typeof import("@/bots/HomeAskBox")> | undefined;
/**
 * Starts loading the ask box's chunk, once. App calls it while a stored session restores, so the box's code is in hand
 * when the Feed first renders instead of being fetched only then. Code only: no request carries the account.
 */
export function preloadHomeAskBox(): Promise<typeof import("@/bots/HomeAskBox")> {
  const chunk = homeAskBoxChunk ??= import("@/bots/HomeAskBox");
  // A failed early fetch is forgotten, so the Feed's own load tries again.
  chunk.catch(() => { if (homeAskBoxChunk === chunk) homeAskBoxChunk = undefined; });
  return chunk;
}
const HomeAskBox = lazy(() => preloadHomeAskBox().then((m) => ({ default: m.HomeAskBox })));
const RegistryStatusBanner = lazy(() => import("./RegistryStatusBanner").then((m) => ({ default: m.RegistryStatusBanner })));

function HomeAskBoxSkeleton() {
  return (
    <div aria-hidden className="mb-6 rounded-3xl border border-border bg-card p-3 pl-5">
      <div className="h-[4.5rem] pt-3"><div className="h-4 w-44 max-w-full rounded-full bg-muted" /></div>
      <div className="-ml-2 flex items-center justify-between gap-2">
        <div className="h-[var(--tc-control-height)] w-20 rounded-full bg-muted" />
        <div className="size-[var(--tc-control-height)] rounded-full bg-muted" />
      </div>
    </div>
  );
}

/** How often this account checks whether its agents need a copy of card.md. */
const CARD_MD_SYNC_MS = 5 * 60_000;

function registeredAgentsFromSources(sources: readonly FeedSource[]): RegisteredFeedAgent[] {
  return sources
    .map((item) => ({
      agentId: item.sourceId,
      label: item.label || item.sourceId,
      outputResource: item.output.database,
      responseResource: item.responses.database,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function cardMdAgentsFromSources(sources: readonly FeedSource[]): CardMdAgent[] {
  return sources.map((item) => ({
    sourceId: item.sourceId,
    responses: item.responses.database,
  }));
}

// These keys belong to the bundled sample only. A real card's media key is never a web URL.
const sampleAssets: Record<string, string> = {
  "birch/assets/shapes.svg": "/home-feed-shapes.svg",
  "dune/articles/second-glance.md": "/home-feed-article.md",
};

async function readArticleBody(key: string, signal: AbortSignal): Promise<string> {
  const path = sampleAssets[key];
  if (!path || !key.endsWith(".md")) throw new Error("Article body unavailable");
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Article body unavailable");
  return response.text();
}

function ArticleBody({ body, readBody }: {
  body: string;
  readBody: (key: string, signal: AbortSignal) => Promise<string>;
}) {
  const [paragraphs, setParagraphs] = useState<string[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setParagraphs(null);
    readBody(body, controller.signal).then(
      (text) => {
        if (!controller.signal.aborted && text.length <= 20_000) {
          setParagraphs(text.split(/\r?\n[ \t]*\r?\n/).map((paragraph) => paragraph.trim()).filter(Boolean));
        }
      },
      () => { /* Unreadable body: the title and lead remain. */ },
    );
    return () => controller.abort();
  }, [body, readBody]);
  if (!paragraphs?.length) return null;
  return <div className="article-body mt-4 min-w-0 break-words text-sm">
    {paragraphs.map((paragraph, index) => <p key={index} className="mt-3 whitespace-pre-wrap leading-relaxed">{paragraph}</p>)}
  </div>;
}

function CardImage({ image, alt }: { image?: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  const src = image ? sampleAssets[image] : undefined;
  if (!src || failed) return null;
  return <img className="mt-4 max-h-80 w-full rounded-xl border border-border bg-muted object-cover" src={src} alt={alt} onError={() => setFailed(true)} />;
}

const INTERACTIVE = "a, button, input, textarea, select, label, summary, details, [role='dialog']";

/**
 * The one Home card. Collapsed, it shows the header, the title (whole, or 2
 * lines with `clampTitle`) and the body (3 lines, with "Show more" when it is
 * cut); `children` (answers, actions) always render inside the border.
 * With `onToggle`, tapping the title or any non-interactive part of the card
 * expands it in place.
 */
export function FeedCardView({ card, sample = true, readBody, now, chip, comments = 0, onOpenComments, expanded = true, clampTitle = false, compact = false, onToggle, onEngage, heading = "h2", children }: {
  card: FeedCard;
  sample?: boolean;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  now?: number;
  chip?: ReactNode;
  expanded?: boolean;
  clampTitle?: boolean;
  /** The card's comment count, shown on the collapsed card when there are any. */
  comments?: number;
  /** Opens the card at its comments. */
  onOpenComments?: () => void;
  /** Header and title only (no body): a snoozed or unreadable card. */
  compact?: boolean;
  onToggle?: () => void;
  onEngage?: () => void;
  heading?: "h2" | "h3";
  children?: ReactNode;
}): JSX.Element {
  const avatar = sample && card.author.avatar ? sampleAssets[card.author.avatar] : undefined;
  const Heading = heading;
  const [moreText, setMoreText] = useState(false);
  const [cut, setCut] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const toComments = useRef(false);
  useEffect(() => {
    if (!expanded || !toComments.current) return;
    toComments.current = false;
    article.current?.querySelector(`[aria-label="${COMMENT_COPY.list}"]`)?.scrollIntoView({ block: "nearest" });
  }, [expanded]);
  const full = expanded || moreText;
  const when = cardTime(card.at, now ?? Date.now());
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || full) { setCut(false); return; }
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [full, compact, card.lead.text]);
  return (
    <article ref={article} className={`${cardClass} ${onToggle ? "cursor-pointer" : ""}`} aria-label={card.title ?? `${card.render} by ${card.author.name}`}
      onFocusCapture={onEngage} onPointerDownCapture={onEngage} onClickCapture={onEngage}
      onClick={onToggle ? (event) => {
        const target = event.target as Element;
        if (target.closest(INTERACTIVE) || window.getSelection()?.toString()) return;
        onToggle();
      } : undefined}>
      {/* The agent name stays whole; a chip that doesn't fit wraps to its own line. */}
      <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-[18px]">
        {avatar
          ? <img src={avatar} alt="" className="size-7 shrink-0 rounded-full bg-muted object-cover" />
          : <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-[12.5px] font-semibold">{card.author.name.trim().charAt(0).toUpperCase() || "?"}</span>}
        <span className="min-w-0 break-words"><span className="font-semibold">{card.author.name}</span>{when && <span className="whitespace-nowrap tabular-nums text-muted-foreground"> · <time dateTime={card.at}>{when}</time></span>}</span>
        {sample && <span className={`ml-auto ${chipClass}`}>{FEED_STRINGS.provenance}</span>}
        {(chip || (!expanded && comments > 0 && onOpenComments)) && <span className="ml-auto flex shrink-0 items-center gap-2">
          {!expanded && comments > 0 && onOpenComments && <button type="button" aria-label={COMMENT_COPY.count(comments)} onClick={() => { toComments.current = true; onOpenComments(); }}
            className={`-my-2 inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-md text-[13px] tabular-nums text-muted-foreground hover:text-foreground ${focusRing}`}>
            <MessageCircleIcon aria-hidden className="size-4" />{comments}
          </button>}
          {chip}
        </span>}
      </div>
      {card.title && <Heading className="mt-2.5 break-words text-[17px] font-semibold leading-[1.3] [text-wrap:balance]">
        {onToggle
          ? <button type="button" aria-expanded={expanded} onClick={onToggle} className={`w-full rounded-sm text-left ${clampTitle && !expanded ? "line-clamp-2" : ""} ${focusRing}`}>{card.title}</button>
          : card.title}
      </Heading>}
      {!compact && card.lead.text && <div ref={body} className={`mt-1 max-w-[60ch] text-[15px] leading-[1.5] ${full ? "" : "line-clamp-3"}`}><CardBody text={card.lead.text} /></div>}
      {/* The 44px target overlaps the next block, so the visible gap to the options stays 12px. */}
      {cut && !full && <button type="button" className={`${quietClass} -mb-4`} onClick={() => setMoreText(true)}>Show more</button>}
      {sample && (card.render === "post" || card.render === "image") && <CardImage image={card.lead.image} alt={card.lead.text} />}
      {expanded && card.render === "thread" && card.replies?.map((reply, index) => (
        <div key={index} className="mt-3 min-w-0 border-l border-border pl-4 text-[15px]">
          <p className="whitespace-pre-wrap break-words"><InlineText text={reply.text} /></p>
        </div>
      ))}
      {expanded && card.render === "article" && card.body && (sample || readBody) && <ArticleBody body={card.body} readBody={readBody ?? readArticleBody} />}
      {card.render === "link" && card.url && <div className="mt-1 min-w-0">
        {isHttpsUrl(card.url)
          ? <FeedLink className="inline-flex min-h-11 max-w-full items-center break-all text-sm underline underline-offset-[3px]" href={card.url}>{FEED_STRINGS.openLink}</FeedLink>
          : <span className="mt-2 block break-all text-sm text-muted-foreground">{card.url}</span>}
      </div>}
      <CardTextContext.Provider value={full}>{children}</CardTextContext.Provider>
      {expanded && card.source && <p className="mt-3 text-[13px] text-muted-foreground">Source: {card.source.url
        ? <FeedLink href={card.source.url} className="inline-flex min-h-11 max-w-full items-center break-all underline underline-offset-[3px]">{card.source.label}</FeedLink>
        : <span className="break-words">{card.source.label}{card.source.ref && ` · ${card.source.ref}`}</span>}</p>}
    </article>
  );
}

/**
 * The Home feed's card, open (the feed lab's design, approved 11-13): one meta line like the compact card's (the
 * agent's mark, its name, its platform's mark, the time, and at the right the status and "Show less"), the title, the
 * body, then `children` (options, conversation, the foot) inside the same surface. `FeedCardView` above stays for the
 * sample feed and the demo card.
 */
export type CardSurface = "default" | "surface" | "reflection" | "bleed";

export function HomeCardView({ card, sample = true, connectedAgent, readBody, status, arrival, onAuthor, agent, seenControl, collapse, post, afterPost, plain = false, inline = false, stickyHeader = false, surface = "default", children }: {
  card: FeedCard;
  sample?: boolean;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  /** The card's one status word ("Needs you", "Done"). */
  status?: string;
  /** Live arrival marker ("new" or "updated") when inserted mid-session. */
  arrival?: ArrivalKind;
  /** Opens everything between the person and the card's agent. */
  onAuthor?: () => void;
  /** The acting agent: its mark and, when it reported one, its platform. Tapping its name shows what it is. */
  agent?: { key: string; profile?: AgentProfile };
  connectedAgent?: boolean;
  /** Optional toggleable seen indicator control shown in the card header meta cluster. */
  seenControl?: ReactNode;
  /** A card opened in place from a list: its "Show less" control, at the top right beside the status. */
  collapse?: ReactNode;
  /** The card's post, the line its row showed: first in the open card, before its title. */
  post?: string;
  /** Right under the post: the options control of a card that asks ("Hide options"). */
  afterPost?: ReactNode;
  /** On a page of its own (a post's page): no card surface around it, so it isn't a card within a card. */
  plain?: boolean;
  /** A card opened inside its row of a list (Sam, 11-17): the row's own padding and nothing else, so it opens into the list instead of floating over it as a second card. */
  inline?: boolean;
  /** Pins the header row (and its close control) inside a scrolling dialog card. */
  stickyHeader?: boolean;
  /** Flexible outer surface when adaptive blocks own the full card canvas (eliminates nested card-in-card chrome). */
  surface?: CardSurface;
  /** The rest of an open card (its options, reply and actions), inside the same surface. */
  children?: ReactNode;
}): JSX.Element {
  const [about, setAbout] = useState(false);
  const avatar = sample && card.author.avatar ? sampleAssets[card.author.avatar] : undefined;
  const connected = connectedAgent && !sample && !card.courier;
  const platform = !connected && agent?.profile?.platform;
  const adaptiveSurface = surface !== "default";
  const articleClass = plain
    ? "min-w-0 text-foreground [overflow-wrap:anywhere]"
    : inline
      ? adaptiveSurface
        ? (stickyHeader ? "min-w-0 px-5 pb-4 text-foreground [overflow-wrap:anywhere] cq:px-7 cq:pb-5" : "min-w-0 px-5 pb-4 pt-5 text-foreground [overflow-wrap:anywhere] cq:px-7 cq:pb-5 cq:pt-5")
        : (stickyHeader ? "min-w-0 px-5 pb-4 text-foreground [overflow-wrap:anywhere] cq:px-6" : "min-w-0 px-5 py-5 text-foreground [overflow-wrap:anywhere] cq:px-6")
      : `min-w-0 overflow-hidden rounded-[22px] border bg-card p-5 text-card-foreground [overflow-wrap:anywhere] cq:p-6 ${agent ? "border-foreground/20 shadow-float" : "border-border shadow-sm"}`;
  // Long unbroken tokens (commit hashes, file paths, URLs) wrap instead of running past the card's edge: overflow-wrap is
  // inherited, and `anywhere` breaks a token only where it cannot fit on a line of its own.
  return (
    <article {...(adaptiveSurface ? { "data-card-surface": surface } : {})} className={articleClass} aria-label={`${card.render} by ${card.author.name}`}>
      {/* One meta line, the compact card's (design round 7), so a card keeps its header row when it opens: the agent's
          mark, its name, its platform's mark, the time, and at the right the status and "Show less". */}
      <div className={`flex min-w-0 ${card.courier ? "items-start" : "items-center"} gap-3${stickyHeader ? " sticky top-0 z-10 -mx-4 bg-card/95 px-4 pb-2 pt-4 backdrop-blur cq:-mx-5 cq:px-5" : ""}`}>
        {agent ? <AgentMark agentKey={agent.key} name={card.author.name} small={!connected} /> : avatar && <img src={avatar} alt="" className="size-7 shrink-0 rounded-full bg-muted object-cover" />}
        <div className={`flex min-h-6 min-w-0 flex-1 ${card.courier ? "items-start" : "items-center"} ${connected ? "flex-wrap" : ""} gap-1.5 text-meta lg:cq:text-sm text-muted-foreground`}>
          {card.courier
            /* A Courier message (another team's): the Courier mark and its sender as the name, then, smaller, the agent
               that relayed it ("via …") and the time; the line wraps, a long sender too, before anything is cut. */
            ? <span data-agent-line className="flex min-h-6 min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <CourierMark />
              {card.courier.from && <span className="min-w-0 max-w-full break-words font-semibold text-foreground">{card.courier.from}</span>}
              <span className={`flex min-w-0 max-w-full items-center gap-1 ${card.courier.from ? "text-xs" : ""}`}>
                {card.courier.from && <span className="shrink-0">via</span>}
                {onAuthor
                  ? <button type="button" aria-expanded={agent ? about : undefined} onClick={agent ? () => setAbout(!about) : onAuthor} className={`-my-2.5 flex min-h-11 min-w-11 max-w-full items-center text-left fine:my-0 fine:min-h-6 fine:min-w-0 ${card.courier.from ? "font-medium" : "font-semibold text-foreground"}`}><span className="truncate underline decoration-border underline-offset-2">{card.author.name}</span></button>
                  : <span className={`max-w-full truncate ${card.courier.from ? "font-medium" : "font-semibold text-foreground"}`}>{card.author.name}</span>}
                {platform && <span className="flex min-w-0 shrink items-center"><PlatformName platform={platform} logoOnly /></span>}
                <span className="shrink-0 before:mr-1 before:content-['·']"><ShortTime at={card.at} day className="tabular-nums" /></span>
              </span>
            </span>
            : <div className={connected ? "contents" : "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"}>
                <span data-agent-line className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5">
                  {/* The name's own box is 44px tall on touch, pulled back by its negative margin so the line stays 24px (critique #8, QA cb784d4). */}
                  {onAuthor
                    ? <button type="button" aria-expanded={agent ? about : undefined} onClick={agent ? () => setAbout(!about) : onAuthor} className={`-my-2.5 flex min-h-11 min-w-11 max-w-full shrink-0 items-center text-left text-foreground fine:my-0 fine:min-h-6 fine:min-w-0 ${adaptiveSurface ? "font-medium" : "font-semibold"}`}><span className={`truncate decoration-border underline-offset-2 ${adaptiveSurface ? "hover:underline" : "underline"}`}>{card.author.name}</span></button>
                    : <span className={`max-w-full shrink-0 truncate text-foreground ${adaptiveSurface ? "font-medium" : "font-semibold"}`}>{card.author.name}</span>}
                  {platform && <span className="flex min-w-0 shrink items-center"><PlatformName platform={platform} logoOnly /></span>}
                </span>
                {connected && <ConnectedAgentLabel />}
                {/* Who a typed card came through ("Holden (through Rocinante)") is in Details; here it was a stub ("via…"). */}
                <p className="flex shrink-0 items-center gap-1.5 cq:before:content-['·']"><ShortTime at={card.at} day className="shrink-0 tabular-nums" /></p>
              </div>}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {sample && <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">{FEED_STRINGS.provenance}</span>}
            {arrival && <ArrivalBadge kind={arrival} />}
            {/* The same status mark as the compact card, so a card keeps its status look when it opens. */}
            {status && status !== "Information" && <span data-status className="flex shrink-0 items-center"><StatusMark status={status} /></span>}
            {seenControl}
            {collapse && <span className="-my-1.5 -mr-1.5 shrink-0">{collapse}</span>}
          </span>
        </div>
      </div>
      {agent && about && <div className="mt-3"><AgentDetails connectedAgent={connected} name={card.author.name} via={card.author.via} profile={agent.profile} onOpen={onAuthor} /></div>}
      {/* Pyramid Layer 1 (the point at a glance): headline first, then distinct 1-sentence takeaway. */}
      {card.type
        ? card.title && card.render !== "article"
          ? <div className="mt-4 flex min-w-0 items-start gap-3"><h2 className="min-w-0 flex-1 break-words font-display text-[19px] font-medium leading-[1.28] tracking-[-0.015em] text-foreground sm:text-[21px] lg:cq:text-[24px]">{card.title}</h2><span className="mt-1 shrink-0"><TypeLabel type={card.type} /></span></div>
          : <div className="mt-4 flex justify-end"><TypeLabel type={card.type} /></div>
        : card.title && card.render !== "article" && <h2 className="mt-4 break-words font-display text-[19px] font-medium leading-[1.28] tracking-[-0.015em] text-foreground sm:text-[21px] lg:cq:text-[24px]">{card.title}</h2>}
      {post && !isDuplicateSummary(card.render !== "article" ? card.title : undefined, post) && <p data-card-post className={`${card.title && card.render !== "article" ? "mt-1.5" : "mt-3"} whitespace-pre-wrap break-words text-[15px] leading-[22px] text-foreground/90 [text-wrap:pretty] cq:text-[15.5px] cq:leading-6 lg:cq:text-[17px] lg:cq:leading-7`}>{post}</p>}
      {afterPost}
      {card.lead.text && <PyramidBody text={card.lead.text} title={card.render !== "article" ? card.title : undefined} summary={post} className="mt-3 text-[14.5px] lg:cq:text-[16px] leading-[1.6] text-foreground/90" />}
      {sample && (card.render === "post" || card.render === "image") && <CardImage image={card.lead.image} alt={card.lead.text} />}
      {card.render === "thread" && card.replies?.map((reply, index) => (
        <div key={index} className="mt-3 min-w-0 border-l-2 border-border pl-4 text-sm">
          <p className="whitespace-pre-wrap break-words"><InlineText text={reply.text} /></p>
        </div>
      ))}
      {card.render === "article" && <div className="mt-4 min-w-0 border-t border-border pt-4">
        {card.title && <h2 className="break-words font-display text-title-2">{card.title}</h2>}
        {card.body && (sample || readBody) && <ArticleBody body={card.body} readBody={readBody ?? readArticleBody} />}
      </div>}
      {card.render === "link" && card.url && <div className="mt-3 min-w-0">
        {isHttpsUrl(card.url)
          ? <FeedLink className="mt-2 inline-flex min-h-8 max-w-full items-center break-all text-sm font-medium underline underline-offset-4" href={card.url}>{FEED_STRINGS.openLink}</FeedLink>
          : <span className="mt-2 block break-all text-sm text-muted-foreground">{card.url}</span>}
      </div>}
      {card.source && <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground">Source: {card.source.url
        ? <FeedLink href={card.source.url} className="inline-block min-h-7 max-w-full break-all underline underline-offset-2">{card.source.label}</FeedLink>
        : <span className="break-words">{card.source.label}{card.source.ref && ` · ${card.source.ref}`}</span>}</p>}
      {children}
    </article>
  );
}

function SampleFeedEntries({ realEntries }: { realEntries: unknown }): JSX.Element {
  const [sampleEntries, setSampleEntries] = useState<unknown | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let controller: AbortController | null = null;
    let timer: NodeJS.Timeout | number | undefined;
    let alive = true;
    const refresh = async () => {
      if (document.visibilityState !== "visible" || controller) return;
      const request = new AbortController();
      controller = request;
      try {
        const response = await fetch("/home-feed-sample.json", { cache: "no-store", signal: request.signal });
        if (response.status === 404) {
          if (alive && !request.signal.aborted) { setSampleEntries([]); setError(false); }
          return;
        }
        if (!response.ok) throw new Error(`Sample feed HTTP ${response.status}`);
        const payload: unknown = await response.json();
        if (alive && !request.signal.aborted) { setSampleEntries(payload); setError(false); }
      } catch {
        if (alive && !request.signal.aborted) setError(true);
      } finally {
        if (controller === request) controller = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void refresh();
        timer ??= setInterval(() => void refresh(), 30_000);
      } else {
        clearInterval(timer);
        timer = undefined;
        controller?.abort();
        controller = null;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(timer);
      controller?.abort();
    };
  }, [retry]);

  const { cards, sample } = selectFeed(realEntries, sampleEntries);
  return <main className="h-full min-w-0 overflow-x-hidden overflow-y-auto bg-background text-foreground" aria-label="Feed">
    <div className="mx-auto w-full max-w-2xl min-w-0 px-3 pb-[calc(var(--tc-bottom-chrome)+2rem)] pt-6 sm:px-5">
      <header className="mb-6"><h1 className="font-display text-3xl font-semibold tracking-tight">{FEED_STRINGS.heading}</h1><p className="mt-1 text-sm text-muted-foreground">{FEED_STRINGS.subtitle}</p></header>
      {sample && <section className="mb-5 rounded-xl border border-border bg-card p-4 text-sm" aria-label={FEED_STRINGS.getStartedHeading}>
        <h2 className="font-display text-lg font-semibold">{FEED_STRINGS.getStartedHeading}</h2>
        <p className="mt-2">{FEED_STRINGS.getStartedBody}</p>
        <FeedLink href={FEED_SKILL_URL} className="mt-3 inline-flex min-h-8 items-center underline underline-offset-2">{FEED_STRINGS.howAgentsPost}</FeedLink>
      </section>}
      {error && <div role="status" className="mb-4 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
        <p>{cards.length ? FEED_STRINGS.stale : FEED_STRINGS.unavailable}</p>
        {!cards.length && <button type="button" className="mt-2 min-h-8 rounded-md border border-border px-3 font-medium text-foreground" onClick={() => setRetry((value) => value + 1)}>{FEED_STRINGS.retry}</button>}
      </div>}
      {sampleEntries === null && !error && !cards.length && <p className="text-sm text-muted-foreground">{FEED_STRINGS.loading}</p>}
      {sampleEntries !== null && !cards.length && <p className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">{FEED_STRINGS.empty}</p>}
      {cards.length > 0 && <div className="grid min-w-0 gap-4">{cards.map((card) => <FeedCardView key={card.key} card={card} sample={sample} />)}</div>}
    </div>
  </main>;
}

export function FeedViewEntries({ realEntries, source, backendUrl, sessionStore, ask, linked, finishSetup, adaptive, privatePosts }: { realEntries: unknown; source?: HomeFeedSource; backendUrl?: string; sessionStore?: SessionStore; ask?: ReactNode; linked?: FeedCardLink | null; finishSetup?: ReactNode; adaptive?: AdaptiveFeedConfig; privatePosts?: PrivateFeedLayout }): JSX.Element {
  // One sheet for every link in the Feed, its cards, briefs and pages included.
  return <>
    {source ? <PersonalRequestsProvider>
      <HomeFeedEntries source={source} ask={ask} linked={linked} finishSetup={finishSetup} adaptive={adaptive} privatePosts={privatePosts} />
    </PersonalRequestsProvider> : <SampleFeedEntries realEntries={realEntries} />}
    <LinkSheetHost backendUrl={backendUrl} sessionStore={sessionStore} />
  </>;
}

function hasPrivateMain(nav: BotsNavState | null, account: string | null) {
  return !!account && nav?.ownerDid?.toLowerCase() === account.toLowerCase()
    && nav.bots.some(bot => bot.key === "main" && bot.environment === "private");
}

// First-use actions only target a mounted private Chat. Classic cannot consume a queued
// prompt, and switching to Bots later must never send an earlier note or file excerpt.
export function useFeedChat(account: string | null) {
  const navigate = useNavigate();
  const nav = useBotsNav();
  const mounted = useMainBotBridge(account);
  const discussWithMain = useCallback((prompt: string) => {
    const bridge = mainBotBridgeStore.snapshot();
    if (!account || bridge?.account.toLowerCase() !== account.toLowerCase() || !hasPrivateMain(botsNavStore.snapshot(), account)) return false;
    bridge.sendMain(prompt);
    void navigate(botPath("main"));
    return true;
  }, [account, navigate]);
  return mounted && hasPrivateMain(nav, account) ? discussWithMain : undefined;
}

function RouterFeedView(props: ComponentProps<typeof FeedView>) {
  const navigate = useNavigate();
  const discussWithMain = useFeedChat(props.tcw?.did ?? null);
  const openConnectors = useCallback(() => {
    void navigate(PATHS.connectors);
  }, [navigate]);
  const openCapture = useCallback(() => {
    void navigate(PATHS.capture);
  }, [navigate]);
  return <FeedViewInner key={`${props.tcw?.did}:${props.tcw?.spaceId}`} {...props} discussWithMain={discussWithMain} openMainChat={() => void navigate(botPath("main"))} openConnectors={openConnectors} openCapture={openCapture} />;
}

export function FeedView(props: { tcw: TinyCloudWeb | null; backendUrl?: string; sessionStore?: SessionStore; onReconnect?: () => void; calendar?: ComponentProps<typeof FailedRecordingBanner>["calendar"] }): JSX.Element {
  const inRouter = useInRouterContext();
  return inRouter ? <RouterFeedView {...props} /> : <FeedViewInner {...props} />;
}

export function useFeedVaultFiles(tcw: TinyCloudWeb | null) {
  const [uploadedFiles, setUploadedFiles] = useState<VaultUploadedFileMeta[]>([]);
  const pending = useRef<Set<string> | null>(null);
  // The initial index can arrive after an upload, while the Feed is still loading other sources.
  const beginListing = useCallback(() => {
    const added = new Set<string>();
    pending.current = added;
    return (files: VaultUploadedFileMeta[]) => {
      if (pending.current !== added) return;
      pending.current = null;
      setUploadedFiles(current => [...current.filter(file => added.has(file.id)), ...files.filter(file => !added.has(file.id))]);
    };
  }, []);
  const handleUploadVaultFile = useCallback(async (file: File): Promise<VaultUploadedFileRecord> => {
    if (!tcw?.spaceId) throw new Error("Sign in to upload files to TinyCloud");
    const saved = await uploadVaultFile(tcw, file);
    pending.current?.add(saved.id);
    const { version: _v, extractedText: _t, ...meta } = saved;
    setUploadedFiles(current => [meta, ...current.filter(item => item.id !== meta.id)]);
    return saved;
  }, [tcw]);
  const handleDeleteVaultFile = useCallback(async (id: string) => {
    if (!tcw?.spaceId) return;
    const next = await deleteVaultFile(tcw, id);
    // A successful delete returns the complete, newer index.
    pending.current = null;
    setUploadedFiles(next);
  }, [tcw]);
  return { uploadedFiles, beginListing, handleUploadVaultFile, handleDeleteVaultFile };
}

function FeedViewInner({ tcw, backendUrl, sessionStore, onReconnect, calendar, discussWithMain, openMainChat, openConnectors, openCapture }: { tcw: TinyCloudWeb | null; backendUrl?: string; sessionStore?: SessionStore; onReconnect?: () => void; calendar?: ComponentProps<typeof FailedRecordingBanner>["calendar"]; discussWithMain?: AdaptiveFeedConfig["onDiscussWithMain"]; openMainChat?: () => void; openConnectors?: () => void; openCapture?: () => void }): JSX.Element {
  const source = useMemo(() => tcw ? homeFeedSourceFor(tcw) : null, [tcw, tcw?.spaceId, tcw?.did]);
  const linked = useFeedCardLink();
  const adaptiveOn = adaptiveFeedEnabled();
  const feedPolicy = useFeedPolicy(tcw, adaptiveOn);
  const [registeredAgents, setRegisteredAgents] = useState<RegisteredFeedAgent[]>([]);
  const [operatorStatus, setOperatorStatus] = useState<FeedOperatorStatus | null>(null);
  const [sqlConnections, setSqlConnections] = useState<{
    owner: string;
    byId: Record<string, ConnectorConnection | null | undefined>;
  }>();
  const connectionOwner = JSON.stringify([tcw?.did, tcw?.spaceId]);
  const { uploadedFiles, beginListing, handleUploadVaultFile, handleDeleteVaultFile } = useFeedVaultFiles(tcw);
  const drainRecord = useSyncExternalStore(
    subscribeBackgroundDrainRecord,
    readBackgroundDrainRecord,
    () => null,
  );
  useEffect(() => {
    const applyFiles = beginListing();
    if (!tcw || !tcw.spaceId) {
      setRegisteredAgents([]);
      setOperatorStatus(null);
      applyFiles([]);
      return;
    }
    let alive = true;
    void inBackground(async () => {
      const liveSources = source?.registeredSources?.() ?? null;
      const [agentsList, operator, vaultFiles] = await Promise.all([
        liveSources !== null
          ? Promise.resolve(registeredAgentsFromSources(liveSources))
          : listRegisteredFeedAgents(tcw),
        adaptiveOn ? checkFeedOperatorReady(tcw).catch(() => null) : Promise.resolve(null),
        adaptiveOn ? listVaultFiles(tcw).catch(() => [] as VaultUploadedFileMeta[]) : Promise.resolve([] as VaultUploadedFileMeta[]),
      ]);
      if (!alive) return;
      setRegisteredAgents(agentsList);
      setOperatorStatus(operator);
      applyFiles(vaultFiles);
    }).catch(() => {});
    return () => { alive = false; };
  }, [tcw, tcw?.did, tcw?.spaceId, source, adaptiveOn, beginListing]);
  // Refresh import counts when a background run settles while the Feed is open.
  useEffect(() => {
    if (!tcw?.spaceId) {
      setSqlConnections(undefined);
      return;
    }
    let alive = true;
    void inBackground(async () => {
      const available = CONNECTORS.filter((c) => c.status === "available");
      const { getConnectorStartupSummary } = await import("@/lib/connectors/connectorStore");
      const connSummary = await getConnectorStartupSummary(tcw).catch(() => ({ ok: false as const }));
      if (!alive) return;
      const byId: Record<string, ConnectorConnection | null | undefined> = {};
      for (const { id } of available) {
        byId[id] = connSummary.ok ? (connSummary.data.connections[id] ?? null) : undefined;
      }
      setSqlConnections({ owner: connectionOwner, byId });
    }).catch(() => {});
    return () => { alive = false; };
  }, [tcw, connectionOwner, drainRecord]);
  const connectorSummaries = useMemo(() => {
    return CONNECTORS.filter((c) => c.status === "available").map((c) => {
      const conn = sqlConnections?.owner === connectionOwner ? sqlConnections.byId[c.id] : undefined;
      return connectorFeedSummary(c, conn, drainRecord);
    });
  }, [sqlConnections, connectionOwner, drainRecord]);
  const handleSendToFeedAgent = useCallback(
    async (agent: RegisteredFeedAgent, text: string) => {
      if (!tcw) throw new Error("Sign in to message agents");
      await sendDirectMessageToFeedAgent(tcw, agent, text);
    },
    [tcw],
  );
  const activeOperatorId =
    feedPolicy.stored?.policy.curator?.mode === "courier_peer"
      ? (feedPolicy.stored.policy.curator.peerHandle ?? feedPolicy.stored.policy.curator.agentId ?? operatorStatus?.agentId ?? null)
      : (operatorStatus?.ready ? (operatorStatus.peerHandle ?? operatorStatus.agentId) : null);
  const activeOperatorLabel =
    feedPolicy.stored?.policy.curator?.mode === "courier_peer"
      ? (feedPolicy.stored.policy.curator.agentLabel ?? operatorStatus?.label ?? null)
      : (operatorStatus?.ready ? (operatorStatus.label ?? null) : null);
  // Agents connected since the last run get the owner's card.md the first time the Feed sees them, and a copy that
  // differs from it is rewritten: on open, and on a change at most every five minutes, behind the Feed's own reads.
  useEffect(() => {
    if (!tcw || !source) return;
    const did = tcw.did;
    const space = tcw.spaceId;
    const account = feedSyncCheckAccount(did, space);
    const sync = () => {
      const liveNow = source.registeredSources?.() ?? null;
      if (liveNow !== null) setRegisteredAgents(registeredAgentsFromSources(liveNow));
      void inBackground(async () => {
        if (tcw.did !== did || tcw.spaceId !== space) return;
        const liveSources = source.registeredSources?.() ?? null;
        if (liveSources !== null) setRegisteredAgents(registeredAgentsFromSources(liveSources));
        const agents = liveSources !== null ? cardMdAgentsFromSources(liveSources) : undefined;
        const agentKey = liveSources !== null
          ? liveSources.map((item) => item.sourceId).sort().join(",")
          : "*";
        const checkKey = feedSyncCheckKey(account, agentKey);
        const now = Date.now();
        const policyClearPending = adaptiveOn && isFeedPolicyClearPending(tcw);
        if (!policyClearPending && now - readFeedSyncCheckedAt(checkKey, now) < CARD_MD_SYNC_MS) return;
        markFeedSyncCheckedInMemory(checkKey, now);
        try {
          const cardDeliveries = await syncCardMd(tcw, agents !== undefined ? { agents } : undefined);
          let policyOk = true;
          if (adaptiveOn && tcw.did === did && tcw.spaceId === space) {
            const policyOpts = {
              ...(agents !== undefined ? { agents } : {}),
              skipClearWhenNull: true,
            };
            const policyDeliveries = await syncFeedPolicy(tcw, policyOpts);
            policyOk = policyDeliveries.every((item) => item.ok);
            await syncOnboardingBriefToAgents(tcw, agents !== undefined ? { agents } : undefined);
          }
          if (cardDeliveries.every((item) => item.ok) && policyOk && !(adaptiveOn && isFeedPolicyClearPending(tcw))) {
            writeFeedSyncCheckedAt(checkKey, now);
          } else {
            clearFeedSyncCheckedAt(checkKey);
          }
        } catch (error: unknown) {
          clearFeedSyncCheckedAt(checkKey);
          console.error("Giving agents card.md failed", error);
        }
      }).catch((error: unknown) => console.error("Giving agents card.md failed", error));
    };
    sync();
    return source.subscribe(sync);
  }, [tcw, source, adaptiveOn]);
  const adaptiveConfig: AdaptiveFeedConfig | undefined = useMemo(
    () =>
      adaptiveOn
        ? {
            enabled: true,
            accountKey: tcw ? `${tcw.did}:${tcw.spaceId}` : undefined,
            policy: feedPolicy.stored?.policy ?? null,
            promptText: feedPolicy.stored?.promptText ?? "",
            connectorSummaries,
            uploadedFiles,
            onUploadVaultFile: tcw?.spaceId ? handleUploadVaultFile : undefined,
            onDeleteVaultFile: tcw?.spaceId ? handleDeleteVaultFile : undefined,
            onReloadPolicy: feedPolicy.reload,
            onSavePolicy: async (nextPolicy, nextPrompt) => { await feedPolicy.save(nextPolicy, nextPrompt); },
            onClearPolicy: async () => { await feedPolicy.clear(); },
            onCheckOperatorReady: tcw ? () => checkFeedOperatorReady(tcw) : undefined,
            onReadCourierHandshake: tcw ? () => readCourierHandshake(tcw) : undefined,
            onSaveCourierHandshake: tcw ? (record) => saveCourierHandshake(tcw, record) : undefined,
            onSyncBriefToAgents: tcw ? async () => {
              await syncFeedPolicy(tcw);
              await syncOnboardingBriefToAgents(tcw);
            } : undefined,
            onSendOnboardingBrief: tcw ? (brief) => saveFeedOnboardingBrief(tcw, brief) : undefined,
            onDiscussWithMain: discussWithMain,
            onOpenConnectors: openConnectors,
            onOpenCapture: openCapture,
          }
        : undefined,
    [adaptiveOn, tcw, tcw?.did, tcw?.spaceId, feedPolicy.stored, connectorSummaries, uploadedFiles, handleUploadVaultFile, handleDeleteVaultFile, feedPolicy.reload, feedPolicy.save, feedPolicy.clear, discussWithMain, openConnectors, openCapture],
  );
  return source
    ? <PrivateFeedPosts key={`${tcw?.did}:${tcw?.spaceId}`} owner={tcw?.did ?? ""}
        openMeetingDraft={connectorSummaries.some(c => c.connected && c.itemCount > 0 && !c.syncIncomplete && !c.syncing)
          ? openMainChat : undefined}>
      {privatePosts => <FeedViewEntries realEntries={[]} source={source} backendUrl={backendUrl} sessionStore={sessionStore} linked={linked} adaptive={adaptiveConfig}
      privatePosts={privatePosts}
      ask={
        <FeedTasks owner={tcw?.did ?? ""}>
          <Suspense fallback={<HomeAskBoxSkeleton />}>
            <HomeAskBox tcw={tcw ?? undefined} onReconnect={onReconnect} loading={<HomeAskBoxSkeleton />}
              feedAgents={registeredAgents} activeFeedAgentId={activeOperatorId} activeFeedAgentLabel={activeOperatorLabel}
              onSendToFeedAgent={tcw ? handleSendToFeedAgent : undefined} />
          </Suspense>
        </FeedTasks>
      }
      finishSetup={<>{calendar && <FailedRecordingBanner calendar={calendar} subject={tcw?.did} />}<Suspense fallback={null}><RegistryStatusBanner tcw={tcw} /></Suspense></>} />}
    </PrivateFeedPosts>
    : <main aria-label="Feed" className="p-6 text-sm text-muted-foreground">Sign in to load your feed.</main>;
}
