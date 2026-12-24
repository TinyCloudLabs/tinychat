import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FC,
  type ReactNode,
} from "react";
import {
  ActionBarPrimitive,
  ComposerPrimitive,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  useMessage,
} from "@assistant-ui/react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  CheckIcon,
  CopyIcon,
  HistoryIcon,
  Loader2Icon,
  Share2Icon,
  SendHorizontalIcon,
  Square,
} from "lucide-react";

import { ImageBudgetScope } from "@/components/assistant-ui/image-budget";
import { MarkdownText } from "@/components/assistant-ui/markdown-text";
import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { HowItWorksLink } from "@/components/ui/how-it-works-link";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  formatCredits,
  getReceipt,
  onReceipt,
  type ReceiptEntry,
} from "@/lib/billingApi";
import { copyText } from "@/lib/copyText";
import { isThreadRefreshing, subscribePrefetchSync } from "@/lib/historyPrefetch";
import { isIndexSyncing, isLocalThreadStorage, subscribeIndexSyncing } from "@/lib/threadStore";
import { SyncingConversationsIndicator } from "@/components/SyncingConversationsIndicator";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";
import {
  createTinychatShareLink,
  findStoredTinychatShareForThread,
  listOwnedTinychatShares,
  shareStopFailureMessage,
  stopOwnedTinychatShare,
  type OwnedTinychatShare,
  type StoredTinychatShare,
} from "@/lib/tinychatShareLinks";
import { sharedWithMeVersion, subscribeSharedWithMe } from "@/lib/sharedWithMe";
import { canOfferChatShare } from "@/lib/chatSharing";
import { getThreadCompaction, subscribeThreadCompaction } from "./chatModelAdapter";
import { ModelVerificationBadge } from "./ModelVerificationBadge";
import { getGatewayReceiptVerified, onGatewayReceipt } from "@/lib/gatewayReceiptStore";
import { ToolActivityChip } from "./ToolActivityChip";
import { useHistoryBodyState } from "./historySkeleton";
import type { SelectionView } from "./modelSelection";

interface ThreadProps {
  tcw: TinyCloudWeb;
  selection: SelectionView;
  onRetrySelection: () => void;
  onReload: () => void;
  /** The composer's toolbar, beside Send: the model chip and the usage chip. */
  composerToolbar?: ReactNode;
}

export const Thread: FC<ThreadProps> = ({ tcw, selection, onRetrySelection, onReload, composerToolbar }) => {
  const threadId = useAuiState((s) => s.threadListItem.remoteId ?? s.threadListItem.id) as string | undefined;
  const isEmpty = useAuiState((s) => s.thread.isEmpty);
  const viewportRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!isEmpty) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    let frame: number | null = null;
    const pinToTop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        viewport.scrollTo({ top: 0, behavior: "instant" });
      });
    };
    const resizeObserver = new ResizeObserver(pinToTop);
    resizeObserver.observe(viewport);
    // Also pin on mount and thread switch; ResizeObserver covers later layout
    // changes such as minimising the recorder while assistant-ui has a pending
    // scroll-to-bottom intent for the empty thread.
    pinToTop();

    return () => {
      resizeObserver.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [threadId, isEmpty]);
  return (
    <TooltipProvider delayDuration={300}>
      <ShareThreadProvider tcw={tcw}>
        <ThreadPrimitive.Root className="flex h-full flex-col bg-background">
          {/* data-bottom-chrome="self": under One Apps' pill the composer, not the scroller, keeps clear of it (index.css). */}
          <ThreadPrimitive.Viewport ref={viewportRef} autoScroll={!isEmpty} data-scroll-root data-bottom-chrome="self" className="relative flex flex-1 flex-col items-center overflow-y-auto scroll-smooth px-4">
            <div className="flex w-full min-w-0 max-w-[46rem] flex-1 flex-col gap-6 pt-8">
              <CompactionIndicator />
              {!selection.canSend && selection.message && (
                <div role="status" className="flex items-center justify-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                  <span>{selection.message}</span>
                  {(selection.saveFailed || selection.message.startsWith("Retry loading")) && <Button type="button" variant="outline" size="sm" onClick={onRetrySelection}>Retry</Button>}
                  {selection.message === "Chat unavailable." && <Button type="button" variant="outline" size="sm" onClick={onReload}>Reload</Button>}
                </div>
              )}
              <ThreadBody />
            </div>

            <Composer selection={selection} toolbar={composerToolbar} isEmpty={isEmpty} />
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </ShareThreadProvider>
    </TooltipProvider>
  );
};

interface ShareThreadContextValue {
  visible: boolean;
  canShare: boolean;
  openShareDialog: () => void;
}

const ShareThreadContext = createContext<ShareThreadContextValue | null>(null);

// Subtle in-thread indicator (spec §C.14): when the active thread has a valid
// compaction checkpoint, older turns are summarized into a system block rather
// than sent verbatim. This surfaces that ("Earlier conversation summarized")
// with a dialog to read the summary, plus a transient "Compacting…" hint. The
// full history stays stored and rendered below — nothing is deleted. Copy is
// provider-agnostic and never names a model/provider vendor (§F.12).
const CompactionIndicator: FC = () => {
  const threadId = useAuiState(
    (s) => s.threadListItem.remoteId ?? s.threadListItem.id,
  ) as string | undefined;
  const info = useSyncExternalStore(
    subscribeThreadCompaction,
    () => getThreadCompaction(threadId),
    () => null,
  );
  const [open, setOpen] = useState(false);

  if (!info || (!info.summary && !info.compacting)) return null;

  if (info.compacting && !info.summary) {
    return (
      <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" />
        <span>Compacting conversation…</span>
      </div>
    );
  }

  return (
    <>
      <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
        <HistoryIcon className="size-3.5" />
        {info.compacting ? (
          <span className="inline-flex items-center gap-1">
            <Loader2Icon className="size-3 animate-spin" />
            Compacting conversation…
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="underline decoration-dotted underline-offset-4 hover:text-foreground"
          >
            Earlier conversation summarized
          </button>
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Conversation summary</DialogTitle>
            <DialogDescription>
              To stay within the model's context, earlier messages are sent as
              this summary. Your full history stays saved and visible below.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            {info.summary}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
};

function shareLinkForStoredShare(share: StoredTinychatShare): string {
  const url = new URL(window.location.href);
  url.pathname = "/chat";
  url.search = "";
  url.hash = `share=${encodeURIComponent(share.token)}`;
  return url.toString();
}

function formatShareDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const ShareThreadProvider: FC<{ tcw: TinyCloudWeb; children: React.ReactNode }> = ({
  tcw,
  children,
}) => {
  const threadId = useAuiState(
    (s) => s.threadListItem.remoteId ?? s.threadListItem.id,
  ) as string;
  const isEmpty = useAuiState((s) => s.thread.isEmpty);
  const isLoading = useAuiState((s) => s.thread.isLoading);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [durationDays, setDurationDays] = useState(7);
  const [share, setShare] = useState<StoredTinychatShare | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);
  const [owned, setOwned] = useState<OwnedTinychatShare[]>([]);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // `visible` gates whether the share button renders at all — only once a
  // chat exchange exists (not empty, history loaded). `canShare` additionally
  // pauses actions while a share link is being created. Subscribing re-renders
  // when the account's share list syncs from its space.
  useSyncExternalStore(subscribeSharedWithMe, sharedWithMeVersion);
  const hasExistingShare = Boolean(threadId && findStoredTinychatShareForThread(threadId));
  const visible = Boolean(
    !isLocalThreadStorage(tcw) &&
      threadId &&
      !isEmpty &&
      !isLoading &&
      canOfferChatShare(hasExistingShare),
  );
  const canShare = Boolean(visible && !creating);

  const refreshOwnedShares = useCallback(async () => {
    try {
      setOwned(await listOwnedTinychatShares(tcw));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [tcw]);

  const openShareDialog = useCallback(() => {
    setShare(threadId ? findStoredTinychatShareForThread(threadId) : null);
    setCopyState("idle");
    setError(null);
    setOpen(true);
    void refreshOwnedShares();
  }, [threadId, refreshOwnedShares]);

  const createShare = async () => {
    if (!canShare) return;
    setCreating(true);
    setError(null);
    setCopyState("idle");
    try {
      const result = await createTinychatShareLink(tcw, threadId, { durationDays });
      const stored = findStoredTinychatShareForThread(threadId);
      setShare(stored ?? { ...result.payload, acceptedAt: result.payload.createdAt, token: result.token });
      await refreshOwnedShares();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const revokeShare = async (shareId: string) => {
    setRevokingId(shareId);
    setError(null);
    try {
      const stopped = await stopOwnedTinychatShare(tcw, shareId);
      if (!stopped.ok) {
        setError(shareStopFailureMessage(stopped.stage));
        return;
      }
      setShare((current) => (current?.id === shareId ? null : current));
      await refreshOwnedShares();
    } finally {
      setRevokingId(null);
    }
  };

  const copyShareLink = async () => {
    if (!share) return;
    setError(null);
    const copied = await copyText(shareLinkForStoredShare(share));
    setCopyState(copied ? "copied" : "failed");
    if (!copied) setError("Could not copy the link. Select it below and copy manually.");
  };

  const value = useMemo(
    () => ({
      visible,
      canShare,
      openShareDialog,
    }),
    [visible, canShare, openShareDialog],
  );

  const link = share ? shareLinkForStoredShare(share) : null;

  return (
    <ShareThreadContext.Provider value={value}>
      {children}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{share ? "Share link ready" : "Share chat"}</DialogTitle>
            <DialogDescription>
              {share
                ? "Copy the existing read-only link for this chat."
                : "Create a read-only link that expires automatically."}
            </DialogDescription>
          </DialogHeader>

          {!share && (
            <label className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">Duration</span>
              <input
                type="number"
                min={1}
                max={365}
                value={durationDays}
                onChange={(event) => setDurationDays(Number(event.currentTarget.value) || 7)}
                // 16 px and 44 px on touch (no iOS focus zoom); compact with a mouse.
                className="h-11 w-20 rounded-md border border-input bg-background px-3 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring fine:h-9 fine:text-sm"
              />
              <span className="text-muted-foreground">days</span>
            </label>
          )}

          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          )}

          {share && link && (
            <div className="rounded-md border border-border bg-muted p-3">
              <div className="text-xs font-medium text-foreground">
                Created {formatShareDate(share.createdAt)}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                Expires {formatShareDate(share.expiresAt)}
              </div>
              <code className="mt-1 block max-h-24 overflow-auto break-all text-xs text-muted-foreground">
                {link}
              </code>
              <Button
                type="button"
                size="sm"
                className="mt-3"
                onClick={() => void copyShareLink()}
              >
                {copyState === "copied" ? "Copied" : "Copy link"}
              </Button>
            </div>
          )}

          {owned.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-foreground">Your shares</div>
              <ul className="flex flex-col gap-2">
                {owned.map((item) => (
                  <li key={item.shareId} className="flex items-center justify-between gap-3 text-sm">
                    <span className="min-w-0 truncate">{item.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      Expires {formatShareDate(item.expiresAt)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={revokingId !== null}
                      onClick={() => void revokeShare(item.shareId)}
                    >
                      {revokingId === item.shareId ? "Revoking..." : "Revoke"}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
            {share ? (
              <Button type="button" onClick={() => void copyShareLink()}>
                {copyState === "copied" ? "Copied" : "Copy link"}
              </Button>
            ) : (
              <Button type="button" onClick={() => void createShare()} disabled={!canShare}>
                {creating ? "Creating..." : "Create link"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ShareThreadContext.Provider>
  );
};

// Decides what fills the viewport: a loading skeleton while the active thread's
// history is being read from KV, the welcome screen for a fresh chat, or the
// message list once messages exist.
const ThreadBody: FC = () => {
  const isLoading = useAuiState((s) => s.thread.isLoading);
  const isEmpty = useAuiState((s) => s.thread.isEmpty);
  const status = useAuiState((s) => s.threadListItem.status);
  const threadId = useAuiState((s) => s.threadListItem.remoteId ?? s.threadListItem.id) as string | undefined;
  const threadRefreshing = useSyncExternalStore(
    subscribePrefetchSync,
    () => isThreadRefreshing(threadId),
    () => false,
  );
  const indexSyncing = useSyncExternalStore(
    subscribeIndexSyncing,
    isIndexSyncing,
    () => false,
  );

  // A switched-to existing thread reports `status: "regular"` and `isEmpty`
  // for ~1 frame before its history `load()` flips `isLoading` on. Treat that
  // gap as loading too, so switching chats never flashes the welcome screen.
  // A brand-new chat (`status: "new"`) is exempt: it has no history to load.
  //
  // A saved chat whose load ran and came back empty (or never started) has no
  // copy here: after the gap it says so instead of showing a skeleton forever.
  const body = useHistoryBodyState(threadId, { status, isLoading, isEmpty });

  if (body === "skeleton") return <HistorySkeleton />;
  if (body === "missing") return <HistoryMissing />;

  return (
    <>
      <ThreadWelcome />

      <ThreadPrimitive.Messages
        components={{
          UserMessage,
          AssistantMessage,
        }}
      />

      {!isEmpty && (threadRefreshing || indexSyncing) ? (
        <SyncingConversationsIndicator className="py-1" />
      ) : null}

      <ThreadPrimitive.If empty={false}>
        <div className="min-h-6 flex-shrink-0" />
      </ThreadPrimitive.If>
    </>
  );
};

export const HISTORY_MISSING_COPY = "This chat's messages couldn't be loaded on this device. Open it again from your chats to retry.";

// A saved chat with no messages to show: its history read failed or nothing is stored here.
const HistoryMissing: FC = () => (
  <p role="status" className="py-8 text-center text-sm text-muted-foreground" data-testid="thread-history-missing">
    {HISTORY_MISSING_COPY}
  </p>
);

// Shimmer placeholder shaped like a short conversation, shown while a thread's
// history loads or while switching between chats.
const HistorySkeleton: FC = () => (
  <div className="flex w-full flex-col gap-6 py-4" aria-hidden>
    <div className="flex w-full justify-end">
      <div className="h-9 w-2/5 animate-pulse rounded-3xl bg-muted" />
    </div>
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center gap-2">
        <div className="size-5 animate-pulse rounded-full bg-muted" />
        <div className="h-3 w-16 animate-pulse rounded bg-muted" />
      </div>
      <div className="flex flex-col gap-2 pl-7">
        <div className="h-3 w-full animate-pulse rounded bg-muted" />
        <div className="h-3 w-11/12 animate-pulse rounded bg-muted" />
        <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
      </div>
    </div>
    <div className="flex w-full justify-end">
      <div className="h-9 w-1/3 animate-pulse rounded-3xl bg-muted" />
    </div>
    <div className="flex flex-col gap-2 pl-7">
      <div className="h-3 w-5/6 animate-pulse rounded bg-muted" />
      <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
    </div>
  </div>
);

const ThreadWelcome: FC = () => {
  return (
    <ThreadPrimitive.Empty>
      <div className="relative -top-20 flex w-full flex-1 flex-col items-center justify-center gap-6 px-4 py-16 pb-24 text-center sm:top-0">
        <div className="flex flex-col items-center gap-2">
          {/* The chat header's title is the screen's h1. */}
          <h2 className="font-display text-title-2">TinyCloud One</h2>
          <p className="max-w-sm text-callout text-muted-foreground">
            Your conversations are private and stored in your TinyCloud space.
          </p>
          <HowItWorksLink section="your-data" />
        </div>
        <div className="grid w-full max-w-xl grid-cols-1 gap-2 sm:grid-cols-2">
          {WELCOME_SUGGESTIONS.map((s) => (
            <ThreadPrimitive.Suggestion
              key={s.text}
              prompt={s.text}
              method="replace"
              autoSend={false}
              className="rounded-xl border border-border bg-card px-4 py-3 text-left text-sm text-foreground transition-colors hover:bg-accent"
              data-testid={s.title === "Markdown demo" ? "chat-markdown-demo" : undefined}
            >
              <span className="block font-medium">{s.title}</span>
              <span className="block text-xs text-muted-foreground">
                {s.text}
              </span>
            </ThreadPrimitive.Suggestion>
          ))}
        </div>
      </div>
    </ThreadPrimitive.Empty>
  );
};

const WELCOME_SUGGESTIONS = [
  {
    title: "Explain a concept",
    text: "Explain how public-key cryptography works, simply.",
  },
  {
    title: "Write some code",
    text: "Write a TypeScript function that debounces a callback.",
  },
  {
    title: "Brainstorm",
    text: "Give me five ideas for a weekend side project.",
  },
  {
    title: "Markdown demo",
    text: "Show me a markdown example with a heading, a bullet list, and a code block.",
  },
];

// The composer is an input group: the message on top, and a toolbar row with
// the model and usage chips and Send. Its bottom padding follows the shell:
// above the tab bar it needs no safe area (the bar has it), over the keyboard
// it tightens to 8 px, and at the screen's edge it clears the home indicator.
// An open update or install prompt, and a short account notice, add their height, so they never cover Send or the model button.
const Composer: FC<{ selection: SelectionView; toolbar?: ReactNode; isEmpty: boolean }> = ({ selection, toolbar, isEmpty }) => {
  // A typed draft and a reply being written live only in this page: a held tinycloud.chat page must not move under them.
  useOriginMoveDeferral(useAuiState((s) => s.thread.isRunning || s.composer.text.trim() !== ""));
  return (
    <div className="sticky bottom-0 z-10 w-full max-w-[46rem] bg-gradient-to-t from-background via-background via-[percentage:calc(100%-3.5rem)] to-transparent pb-[calc(max(1rem,env(safe-area-inset-bottom))+var(--tc-prompt-clearance,0px))] pt-2 [html[data-keyboard=open]_&]:pb-[calc(0.5rem+var(--tc-prompt-clearance,0px))] [html[data-nav=tabbar]:not([data-keyboard=open]):not([data-pill])_&]:pb-[calc(0.75rem+var(--tc-prompt-clearance,0px))] [html[data-pill]:not([data-keyboard=open])_&]:pb-[calc(var(--tc-bottom-chrome)+0.75rem)]">
      <div className="relative">
        <ScrollToBottom hidden={isEmpty} />
      </div>
      <ComposerPrimitive.Root className="flex flex-col rounded-2xl border border-input bg-card shadow-sm transition-shadow focus-within:border-ring focus-within:shadow-md">
        <ComposerPrimitive.Input
          autoFocus
          data-chat-composer=""
          rows={1}
          placeholder="Message TinyCloud One…"
          disabled={!selection.canSend}
          // Always 16px: smaller text makes iOS zoom the page when the field
          // gains focus, and the composer reads the same on every device.
          className="max-h-40 min-h-11 resize-none bg-transparent px-4 pb-1 pt-3 text-body outline-none placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-2 p-1.5 pl-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">{toolbar}</div>
          <ThreadPrimitive.If running={false}>
            <ComposerPrimitive.Send asChild>
              <TooltipIconButton
                tooltip={selection.canSend ? "Send" : (selection.message ?? "Choose a model before sending")}
                side="top"
                type="submit"
                disabled={!selection.canSend}
                className="size-11 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 fine:size-9"
              >
                <SendHorizontalIcon className="size-4" />
              </TooltipIconButton>
            </ComposerPrimitive.Send>
          </ThreadPrimitive.If>
          <ThreadPrimitive.If running>
            <ComposerPrimitive.Cancel asChild>
              <TooltipIconButton
                tooltip="Stop"
                side="top"
                className="size-11 shrink-0 rounded-full border border-input text-foreground hover:bg-accent fine:size-9"
              >
                <Square className="size-4 fill-current" />
              </TooltipIconButton>
            </ComposerPrimitive.Cancel>
          </ThreadPrimitive.If>
        </div>
      </ComposerPrimitive.Root>
    </div>
  );
};

const UserMessage: FC = () => (
  <MessagePrimitive.Root className="flex w-full min-w-0 flex-col items-end gap-1">
    <div className="max-w-[80%] overflow-hidden break-words rounded-3xl bg-muted px-5 py-2.5 text-sm leading-relaxed text-foreground">
      <MessagePrimitive.Parts />
    </div>
    <ReceiptFooter />
  </MessagePrimitive.Root>
);

export const AssistantMessage: FC = () => {
  // Messages are keyed by position, so a component can be reused for another message: its images get a fresh budget.
  const messageId = useMessage((message) => message.id);
  return (
    <MessagePrimitive.Root className="group flex w-full min-w-0 flex-col gap-1">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
          T
        </span>
        <span>TinyCloud One</span>
      </div>
      <div className="min-w-0 pl-7 text-sm leading-relaxed text-foreground">
        <ImageBudgetScope messageId={messageId}>
          <MessagePrimitive.Parts components={{ Text: MarkdownText }} />
        </ImageBudgetScope>
        <ThinkingIndicator />
        <StreamingCursor />
        <ToolActivityChip />
        <GatewayReceiptMark />
      </div>
      <MessagePrimitive.Error>
        <ErrorPrimitive.Root className="ml-7 mt-1 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
          <ErrorPrimitive.Message className="leading-relaxed" />
        </ErrorPrimitive.Root>
      </MessagePrimitive.Error>
      <AssistantActionBar />
      <div className="pl-7">
        <ModelVerificationBadge />
      </div>
    </MessagePrimitive.Root>
  );
};
const GatewayReceiptMark: FC = () => {
  const messageId = useMessage((message) => message.id);
  const verified = useSyncExternalStore(
    (notify) => onGatewayReceipt(messageId, notify),
    () => getGatewayReceiptVerified(messageId),
    () => false,
  );
  if (!verified) return null;
  return (
    <span
      aria-label="Enclave verified"
      className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-300"
      data-testid="gateway-receipt-verified"
      role="status"
      title="Enclave verified"
    >
      <CheckIcon aria-hidden="true" className="size-3.5" />
      Enclave verified
    </span>
  );
};

// Three-way phase for the running assistant message — exactly one of the two
// indicators below matches each phase, so the handoff is mutually exclusive.
function useAssistantStreamPhase(): "idle" | "thinking" | "writing" {
  return useMessage((m) => {
    if (m.role !== "assistant" || m.status?.type !== "running") return "idle";
    const hasText = m.content.some((part) => {
      const p = part as { type?: string; text?: unknown };
      return (
        p.type === "text" && typeof p.text === "string" && p.text.length > 0
      );
    });
    return hasText ? "writing" : "thinking";
  });
}

// Pre-first-token placeholder. Derived from message state — NOT
// MessagePartPrimitive.InProgress, which crashes as a direct bubble child
// outside part scope. h-[1.625em] matches the first text line to avoid jump.
const ThinkingIndicator: FC = () => {
  const phase = useAssistantStreamPhase();
  if (phase !== "thinking") return null;
  return (
    <div role="status" className="flex h-[1.625em] items-center gap-1">
      <span className="sr-only">Generating response…</span>
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-muted-foreground/60 motion-safe:animate-bounce"
      />
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-muted-foreground/60 motion-safe:animate-bounce"
        style={{ animationDelay: "150ms" }}
      />
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-muted-foreground/60 motion-safe:animate-bounce"
        style={{ animationDelay: "300ms" }}
      />
    </div>
  );
};

// Streaming caret. Sits on its own line beneath the markdown column — the last
// node is usually a block, so true inline-at-end placement is unpredictable.
// Decorative because ThinkingIndicator's role=status already announced the run.
const StreamingCursor: FC = () => {
  const phase = useAssistantStreamPhase();
  if (phase !== "writing") return null;
  return (
    <div aria-hidden className="flex h-4 items-center">
      <span className="block h-3.5 w-[2px] rounded-sm bg-foreground/70 motion-safe:animate-pulse" />
    </div>
  );
};

const AssistantActionBar: FC = () => (
  <div className="flex items-center gap-2 pl-6">
    {/* Always visible (no hover-reveal) — hover felt finicky; hideWhenRunning
        still keeps it out of the way while a reply is streaming. */}
    <ActionBarPrimitive.Root
      hideWhenRunning
      className="flex items-center gap-1"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip="Copy" className="size-11 md:size-7">
          <MessagePrimitive.If copied>
            <CheckIcon />
          </MessagePrimitive.If>
          <MessagePrimitive.If copied={false}>
            <CopyIcon />
          </MessagePrimitive.If>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>
    {/* Share sits outside the per-message action bar, so hideWhenRunning
        doesn't cover it — gate on the thread's running state directly. */}
    <ThreadPrimitive.If running={false}>
      <ShareThreadAction />
    </ThreadPrimitive.If>
    <ReceiptFooter />
  </div>
);

// Renders nothing until a chat exchange exists (see `visible` in
// ShareThreadProvider) — no disabled placeholder for empty/loading threads.
// Only the transient link-creation state keeps a disabled button.
const ShareThreadAction: FC = () => {
  const share = useContext(ShareThreadContext);
  if (!share?.visible) return null;
  return (
    <TooltipIconButton
      tooltip="Share chat"
      disabled={!share.canShare}
      onClick={share.openShareDialog}
      className="size-11 md:size-7"
    >
      <Share2Icon />
    </TooltipIconButton>
  );
};

// Always-on per-message receipt (spec §5.3). One exchange registers two
// entries: the input (prompt) share on the user message and the output
// (completion) share on the assistant message; the two always sum to the
// charged total. Renders only when the session receipt store has THIS message
// id — historical messages from before a reload have none (persisting receipts
// is a v2 follow-up). Subscribes to the store so the line appears the moment
// the stream completes without re-mounting the message; a non-interactive,
// screen-reader-safe span that does not shift layout during streaming.
const ReceiptFooter: FC = () => {
  const messageId = useMessage((m) => m.id);
  const [entry, setEntry] = useState<ReceiptEntry | undefined>(() =>
    getReceipt(messageId),
  );
  useEffect(() => {
    // Re-check on mount in case the receipt landed between render + effect.
    setEntry(getReceipt(messageId));
    return onReceipt((id, e) => {
      if (id === messageId) setEntry(e);
    });
  }, [messageId]);
  if (entry === undefined) return null;
  const label =
    entry.side === "input"
      ? "Input cost — includes conversation context"
      : entry.includesUpkeep
        ? `Cost: ${formatCredits(entry.credits)} — includes memory upkeep`
        : `Cost: ${formatCredits(entry.credits)}`;
  return (
    <span
      className="text-[11px] leading-none text-muted-foreground/70 tabular-nums"
      aria-label={label}
      title={entry.side === "input" || entry.includesUpkeep ? label : undefined}
    >
      {formatCredits(entry.credits)}
    </span>
  );
};

export const ScrollToBottom: FC<{ hidden?: boolean }> = ({ hidden = false }) => {
  if (hidden) return null;
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip="Scroll to bottom"
        className="absolute -top-10 left-1/2 z-10 size-[44px] -translate-x-1/2 rounded-full border border-border bg-background shadow-sm disabled:invisible md:size-8"
      >
        <ArrowDownIcon className="size-[20px]" />
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};
