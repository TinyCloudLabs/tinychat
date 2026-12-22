import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ThumbsDownIcon, ThumbsUpIcon, XIcon } from "lucide-react";
import type { FeedResponse } from "@tinycloud/sdk-services/feed";
import {
  FEED_RATING_NOTE_MAX,
  activeCardRating,
  cardRatingReasonLabel,
  latestCardRatingResponse,
  normalizeCardRatingNote,
  type FeedCardRatingPayloadData,
  type FeedRatingReasonId,
  type FeedRatingVote,
} from "./cardRating";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import { withDeadline } from "@/lib/abortTimeout";

type TrayComponent = typeof import("./CardRatingTray").CardRatingTray;
let cachedTray: TrayComponent | undefined;
let trayLoad: Promise<TrayComponent> | undefined;

function loadCardRatingTray(): Promise<TrayComponent> {
  if (cachedTray) return Promise.resolve(cachedTray);
  trayLoad ??= withDeadline(15000, () => import("./CardRatingTray")).then(
    (module) => (cachedTray = module.CardRatingTray),
    (error) => {
      trayLoad = undefined;
      throw error;
    },
  );
  return trayLoad;
}

export interface CardRatingProps {
  entry: HomeFeedEntry;
  responses: readonly FeedResponse[];
  source: HomeFeedSource;
  compactFooter?: boolean;
  onRated?: (entry: HomeFeedEntry, response: FeedResponse) => void;
}

interface OptimisticRating {
  responseId: string;
  vote: FeedRatingVote;
  reason?: string;
  note?: string;
  baseSequence: number;
}

interface FailedRetry {
  data: FeedCardRatingPayloadData;
  responseId: string;
  createdAt: string;
  targetVote: FeedRatingVote;
  targetReason?: string;
  targetNote?: string;
  prevOptimistic: OptimisticRating | null;
  prevLatestId: string | undefined;
}

const HELD_STATUS_TEXT = "Saved on this device; will send when online";

function downSummaryLabel(reason?: string, note?: string): string {
  const reasonLabel = reason ? (cardRatingReasonLabel(reason) ?? reason) : undefined;
  if (reasonLabel) return `Marked bad · ${reasonLabel}`;
  if (note) return "Marked bad · Note saved";
  return "Marked bad";
}

/**
 * Slim thumbs-up/down control and its below-footer drawer/summary slot for open Feed cards.
 * Returns empty slots when `source.sendCardRating` is unavailable (sample / non-backed cards).
 */
export function useCardRatingSlots({
  entry,
  responses,
  source,
  compactFooter = false,
  onRated,
}: CardRatingProps): { rating?: ReactNode; ratingBelow?: ReactNode } {
  const enabled = typeof source.sendCardRating === "function";
  const cardScope = `${entry.source.sourceId}\0${entry.state.card.cardId}\0${entry.state.card.revision}\0${entry.state.card.issuanceId}`;

  const stored = useMemo(() => activeCardRating(responses), [responses]);
  const latestStored = useMemo(() => latestCardRatingResponse(responses), [responses]);

  const [optimistic, setOptimistic] = useState<OptimisticRating | null>(null);
  const [trayOpen, setTrayOpen] = useState(false);
  const [trayFailed, setTrayFailed] = useState(false);
  const [trayAttempt, setTrayAttempt] = useState(0);
  const [upPromptVisible, setUpPromptVisible] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "held" | "error">("idle");
  const [failedRetry, setFailedRetry] = useState<FailedRetry | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [Tray, setTray] = useState<TrayComponent | undefined>(() => cachedTray);

  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const writeSeqRef = useRef(0);
  const latestIdRef = useRef<string | undefined>(latestStored?.response.responseId);
  const ownIdsRef = useRef<Set<string>>(new Set());
  const optimisticRef = useRef<OptimisticRating | null>(null);
  optimisticRef.current = optimistic;

  const entryRef = useRef(entry);
  entryRef.current = entry;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const onRatedRef = useRef(onRated);
  onRatedRef.current = onRated;

  useEffect(() => {
    writeSeqRef.current += 1;
    optimisticRef.current = null;
    ownIdsRef.current.clear();
    setOptimistic(null);
    setTrayOpen(false);
    setUpPromptVisible(false);
    setStatus("idle");
    setFailedRetry(null);
    setAnnouncement("");
    latestIdRef.current = latestStored?.response.responseId;
  }, [cardScope]);

  useEffect(() => {
    if (!optimistic && latestStored?.response.responseId && !ownIdsRef.current.has(latestStored.response.responseId)) {
      latestIdRef.current = latestStored.response.responseId;
    }
  }, [optimistic, latestStored]);

  useEffect(() => {
    if (!optimistic) return;
    if (responses.some((response) => response.responseId === optimistic.responseId)) {
      setOptimistic(null);
      setStatus((current) => (current === "held" ? "idle" : current));
      setAnnouncement((current) => (current === `${HELD_STATUS_TEXT}.` ? "" : current));
      return;
    }
    if (
      latestStored &&
      latestStored.response.sequence > optimistic.baseSequence &&
      !ownIdsRef.current.has(latestStored.response.responseId)
    ) {
      setOptimistic(null);
      setTrayOpen(false);
      setUpPromptVisible(false);
      setStatus((current) => (current === "held" ? "idle" : current));
      setAnnouncement((current) => (current === `${HELD_STATUS_TEXT}.` ? "" : current));
    }
  }, [optimistic, responses, latestStored]);

  useEffect(() => {
    if (!trayOpen || Tray) return;
    let alive = true;
    setTrayFailed(false);
    void loadCardRatingTray()
      .then((Loaded) => {
        if (alive) setTray(() => Loaded);
      })
      .catch(() => { if (alive) setTrayFailed(true); });
    return () => {
      alive = false;
    };
  }, [trayOpen, Tray, trayAttempt]);

  if (!enabled) return {};

  const active = optimistic
    ? optimistic.vote === "clear"
      ? undefined
      : {
          responseId: optimistic.responseId,
          vote: optimistic.vote,
          ...(optimistic.reason ? { reason: optimistic.reason } : {}),
          ...(optimistic.note ? { note: optimistic.note } : {}),
        }
    : stored;

  function commitRating(data: FeedCardRatingPayloadData, retryMeta?: { responseId: string; createdAt: string }) {
    const sender = sourceRef.current.sendCardRating;
    if (!sender) return;

    const responseId = retryMeta?.responseId ?? crypto.randomUUID();
    const createdAt = retryMeta?.createdAt ?? new Date().toISOString();
    ownIdsRef.current.add(responseId);
    const prevOptimistic = optimisticRef.current;
    const prevLatestId = latestIdRef.current;
    const baseSequence = latestStored?.response.sequence ?? 0;

    const nextOptimistic: OptimisticRating = {
      responseId,
      vote: data.vote,
      ...(data.reason ? { reason: data.reason } : {}),
      ...(data.note ? { note: data.note } : {}),
      baseSequence,
    };

    latestIdRef.current = responseId;
    optimisticRef.current = nextOptimistic;
    setOptimistic(nextOptimistic);
    setFailedRetry(null);
    setStatus("saving");

    const seq = ++writeSeqRef.current;
    const isRetry = retryMeta !== undefined;
    const targetEntry = entryRef.current;
    const targetSource = sourceRef.current;

    writeQueueRef.current = writeQueueRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const saved = await sender(targetEntry, data, { hold: true, responseId, createdAt });
          onRatedRef.current?.(targetEntry, saved);
          if (writeSeqRef.current === seq) {
            setStatus("idle");
            if (isRetry) setAnnouncement("Rating saved.");
          }
        } catch {
          const held = !!targetSource.holdsAnswer?.(targetEntry, responseId);
          if (held) {
            if (writeSeqRef.current === seq) {
              setStatus("held");
              setAnnouncement(`${HELD_STATUS_TEXT}.`);
            }
            return;
          }
          if (writeSeqRef.current === seq) {
            latestIdRef.current = prevLatestId;
            optimisticRef.current = prevOptimistic;
            setOptimistic(prevOptimistic);
            setTrayOpen(false);
            setUpPromptVisible(false);
            setStatus("error");
            setFailedRetry({
              data,
              responseId,
              createdAt,
              targetVote: data.vote,
              ...(data.reason ? { targetReason: data.reason } : {}),
              ...(data.note ? { targetNote: data.note } : {}),
              prevOptimistic,
              prevLatestId,
            });
            setAnnouncement("Couldn't save rating.");
          }
        }
      });
  }

  function handleThumb(vote: "up" | "down") {
    const supersedes = latestIdRef.current ?? latestStored?.response.responseId;
    if (active?.vote === vote) {
      setTrayOpen(false);
      setUpPromptVisible(false);
      setAnnouncement("Card rating cleared.");
      commitRating({
        vote: "clear",
        ...(supersedes ? { supersedesResponseId: supersedes } : {}),
      });
      return;
    }

    if (vote === "up") {
      setTrayOpen(false);
      setUpPromptVisible(true);
      setAnnouncement("Marked good card.");
      commitRating({
        vote: "up",
        ...(supersedes ? { supersedesResponseId: supersedes } : {}),
      });
      return;
    }

    setUpPromptVisible(false);
    setTrayOpen(true);
    setAnnouncement("Marked bad card.");
    commitRating({
      vote: "down",
      ...(supersedes ? { supersedesResponseId: supersedes } : {}),
    });
  }

  function handleSelectReason(reason: FeedRatingReasonId, rawNote: string) {
    const note = normalizeCardRatingNote(rawNote);
    if (note && note.length > FEED_RATING_NOTE_MAX) return;
    const supersedes = latestIdRef.current ?? latestStored?.response.responseId;
    setTrayOpen(false);
    setAnnouncement(`Marked bad: ${cardRatingReasonLabel(reason) ?? reason}.`);
    commitRating({
      vote: "down",
      reason,
      ...(note ? { note } : {}),
      ...(supersedes ? { supersedesResponseId: supersedes } : {}),
    });
  }

  function handleSubmitNote(rawNote: string, reason?: string) {
    if (!active) return;
    const note = normalizeCardRatingNote(rawNote);
    if (note && note.length > FEED_RATING_NOTE_MAX) return;
    const supersedes = latestIdRef.current ?? latestStored?.response.responseId;
    setTrayOpen(false);
    setUpPromptVisible(false);
    setAnnouncement(
      note
        ? active.vote === "up"
          ? "Good card note saved."
          : "Bad card note saved."
        : active.note
          ? "Card rating note cleared."
          : "Card rating updated.",
    );
    commitRating({
      vote: active.vote,
      ...(active.vote === "down" && reason ? { reason } : {}),
      ...(note ? { note } : {}),
      ...(supersedes ? { supersedesResponseId: supersedes } : {}),
    });
  }

  function handleRetry() {
    if (!failedRetry) return;
    setAnnouncement("");
    if (failedRetry.targetVote === "down" && !failedRetry.targetReason && !failedRetry.targetNote) {
      setUpPromptVisible(false);
      setTrayOpen(true);
    } else if (failedRetry.targetVote === "up" && !failedRetry.targetNote) {
      setTrayOpen(false);
      setUpPromptVisible(true);
    } else {
      setTrayOpen(false);
      setUpPromptVisible(false);
    }
    commitRating(failedRetry.data, { responseId: failedRetry.responseId, createdAt: failedRetry.createdAt });
  }

  const upActive = active?.vote === "up";
  const downActive = active?.vote === "down";

  const thumbBase =
    "inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-9";
  const inactiveColor = compactFooter
    ? "text-[var(--af-ink-meta)] hover:bg-surface-2 hover:text-[var(--af-ink-primary)]"
    : "text-muted-foreground hover:bg-surface-2 hover:text-foreground";
  const iconSize = compactFooter ? "size-3.5" : "size-4";

  const rating = (
    <div role="group" aria-label="Rate this card" className="inline-flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        aria-label="Mark good card"
        aria-pressed={upActive}
        onClick={() => handleThumb("up")}
        className={`${thumbBase} ${
          upActive
            ? "bg-emerald-500/10 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300"
            : inactiveColor
        }`}
      >
        <ThumbsUpIcon aria-hidden className={`${iconSize} ${upActive ? "fill-current" : ""}`} />
      </button>
      <button
        type="button"
        aria-label="Mark bad card"
        aria-pressed={downActive}
        onClick={() => handleThumb("down")}
        className={`${thumbBase} ${
          downActive
            ? "bg-rose-500/10 text-rose-800 dark:bg-rose-400/15 dark:text-rose-300"
            : inactiveColor
        }`}
      >
        <ThumbsDownIcon aria-hidden className={`${iconSize} ${downActive ? "fill-current" : ""}`} />
      </button>
    </div>
  );

  const showTray = trayOpen && !!active;
  const showDownSummary = !trayOpen && active?.vote === "down";
  const showUpPrompt = !trayOpen && active?.vote === "up" && upPromptVisible;
  const showUpSummary = !trayOpen && active?.vote === "up" && !upPromptVisible && !!active.note;
  const hasVisibleBelow = showTray || showDownSummary || showUpPrompt || showUpSummary || status === "held" || status === "error";

  const ratingBelow =
    hasVisibleBelow || announcement ? (
      <div className="min-w-0">
        {showTray &&
          (Tray ? (
            <Tray
              key={active.vote}
              vote={active.vote}
              initialReason={active.reason}
              initialNote={active.note}
              onSelectReason={handleSelectReason}
              onSubmitNote={handleSubmitNote}
              onClose={() => setTrayOpen(false)}
            />
          ) : (
            trayFailed ? <p role="alert" className="mt-2 text-xs">Couldn’t load rating details. Check your connection. If this keeps happening, reopen the app.{" "}
              <button type="button" className="underline" onClick={() => setTrayAttempt((n) => n + 1)}>Try again</button>{" "}
              <button type="button" className="underline" onClick={() => setTrayOpen(false)}>Close</button>
            </p> : <p role="status" className="mt-2 text-xs text-muted-foreground">Loading…</p>
          ))}

        {showDownSummary && (
          <p data-rating-summary="down" className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span>{downSummaryLabel(active.reason, active.note)}</span>
            <span aria-hidden>·</span>
            <button
              type="button"
              onClick={() => setTrayOpen(true)}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-1.5 font-medium text-foreground underline decoration-border underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-0 fine:px-0.5"
            >
              Edit
            </button>
          </p>
        )}

        {showUpPrompt && (
          <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
            <button
              type="button"
              onClick={() => {
                setUpPromptVisible(false);
                setTrayOpen(true);
              }}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-1.5 font-medium text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-0 fine:px-0.5"
            >
              Add a note
            </button>
            <button
              type="button"
              aria-label="Dismiss add a note"
              onClick={() => setUpPromptVisible(false)}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-9"
            >
              <XIcon aria-hidden className="size-3.5" />
            </button>
          </div>
        )}

        {showUpSummary && (
          <p data-rating-summary="up" className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span>Marked good · Note saved</span>
            <span aria-hidden>·</span>
            <button
              type="button"
              onClick={() => setTrayOpen(true)}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-1.5 font-medium text-foreground underline decoration-border underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-0 fine:px-0.5"
            >
              Edit
            </button>
          </p>
        )}

        {status === "held" && (
          <p role="status" className="mt-1 text-xs text-muted-foreground">
            {HELD_STATUS_TEXT}
          </p>
        )}

        {status === "error" && (
          <p role="alert" className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-red-700 dark:text-red-400">
            <span>Couldn't save rating</span>
            <button
              type="button"
              onClick={handleRetry}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-1.5 font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-0 fine:px-0.5"
            >
              Retry
            </button>
          </p>
        )}

        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </p>
      </div>
    ) : undefined;

  return { rating, ratingBelow };
}

export function CardRatingController({
  children,
  ...props
}: CardRatingProps & {
  children: (slots: { rating?: ReactNode; ratingBelow?: ReactNode }) => ReactNode;
}) {
  return <>{children(useCardRatingSlots(props))}</>;
}

export function CardRatingBar(props: CardRatingProps) {
  const { rating, ratingBelow } = useCardRatingSlots(props);
  if (!rating) return null;
  return (
    <div className="border-t border-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">Was this card helpful?</span>
        {rating}
      </div>
      {ratingBelow}
    </div>
  );
}
