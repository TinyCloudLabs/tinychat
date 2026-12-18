import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { SessionStore } from "@tinyboilerplate/client";
import { useChatRuntime } from "./runtime";
import { ReplicationFirstLoadSignal } from "../lib/replication/ReplicationFirstLoadSignal";
import { Thread } from "./Thread";
import { ThreadList } from "./ThreadList";
import { useAgentAccess } from "./useAgentEnablement";
import { ChatViewAgentEnablementBanner } from "./AgentEnablementBanner";
import { appendCompaction, getLatestCompaction } from "../lib/threadStore";
import { completeChat, emitReceipt, type ChatMessage } from "../lib/chatApi";
import { COMPACTION_SUMMARY_MAX_TOKENS } from "./compaction";
import {
  aggregateTurnCredits,
  createBillingClient,
  getCachedRates,
  type BillingStatus,
} from "../lib/billingApi";
import { useSizeClass } from "@/lib/sizeClass";
import { setClassicNewChat } from "@/lib/desktopMenu";
import { createConnectorMeetingsClient } from "../lib/connectors/meetingsApi";
import { createConnectorWebhooksClient } from "../lib/connectors/webhooksApi";
import {
  fetchFirefliesServerImportCapability,
  firefliesServerImportEnabled,
  type FirefliesServerImportCapabilities,
} from "../lib/connectors/firefliesServerImportFeature";
import { createBrowserMeetingTurnRetriever } from "../lib/meetingChat/retriever";
import { createMeetingMessageRegistry } from "./pendingHandoff";
import type { ModelSelectionController, SelectionView } from "./modelSelection";
import { ChatHeader } from "./ChatHeader";
import { ChatsPaneHeader, ChatsSheet } from "./ChatsSheet";
import { ModelVerificationIndicator } from "./ModelVerificationIndicator";
import { WebSearchToggle } from "./WebSearchToggle";
import { promotedCanvasForTurn } from "../lib/conversationCanvasStore";
import type { CreditLimitContext } from "../lib/creditLimit";

export function ChatWorkspace(props: {
  tcw: TinyCloudWeb;
  sessionStore: SessionStore;
  backendUrl: string;
  selectionControllerRef: React.MutableRefObject<ModelSelectionController | null>;
  selectionView: SelectionView;
  memoryRef: React.MutableRefObject<string | null>;
  onSelectionView: (view: SelectionView) => void;
  onSelectionAuthFailure: () => void;
  onMemoryUpdated: (doc: string | null) => void;
  onBackgroundUsageSettled?: () => void | Promise<void>;
  contextTokensFor: (modelId: string) => number;
  /** The composer's toolbar: the model chip and the usage chip (App owns both). */
  composerToolbar?: ReactNode;
  /** The phone app's live-recording chip. */
  headerRecorder?: ReactNode;
  /** Settings is reachable from the Chats sheet (it is not in local validation). */
  settings: boolean;
  billingStatus: BillingStatus | null;
  /** Plan name and reset time for the message shown when a turn gets no reply for lack of credits. */
  getCreditLimitContext?: () => CreditLimitContext;
  /** True while Classic Chat is visible; pauses background history prefetch when hidden. */
  prefetchActive?: boolean;
}) {
  const {
    agentEnabledRef, activeThreadIdRef, privateAccessRef, waitForInitialProbe, onDelegationError, capability,
  } = useAgentAccess();
  // Only the agent route can search the web.
  const webSearch = capability === "enabled" || capability === "available";
  const meetingMessageRegistry = useMemo(() => createMeetingMessageRegistry(), [props.tcw]);
  const [firefliesCapabilities, setFirefliesCapabilities] = useState<FirefliesServerImportCapabilities | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetchFirefliesServerImportCapability(props.backendUrl, fetch, controller.signal).then((caps) => {
      if (!controller.signal.aborted) setFirefliesCapabilities(caps);
    });
    return () => controller.abort();
  }, [props.backendUrl]);
  const firefliesKvAllowed = firefliesServerImportEnabled(undefined, firefliesCapabilities);
  const firefliesPurgeChecker = useMemo(() => {
    const webhooks = createConnectorWebhooksClient(props.backendUrl, { sessionStore: props.sessionStore });
    return (meetingId: string, writtenAt?: string) => webhooks.checkPurge(meetingId, writtenAt ?? null, "fireflies");
  }, [props.backendUrl, props.sessionStore]);

  // One instance per mounted workspace: its thread selection state is
  // intentionally in-memory only, survives render churn, and vanishes on a
  // workspace reload. It receives only browser-local handles and the existing
  // session-backed metadata/content client.
  const meetingRetriever = useMemo(
    () => createBrowserMeetingTurnRetriever({
      tcw: props.tcw,
      meetings: createConnectorMeetingsClient(props.backendUrl, {
        sessionStore: props.sessionStore,
      }),
      firefliesKv: {
        enabled: firefliesKvAllowed,
        isFirefliesPurged: firefliesPurgeChecker,
      },
    }),
    [props.tcw, props.sessionStore, props.backendUrl, privateAccessRef.current, firefliesKvAllowed, firefliesPurgeChecker],
  );

  const deps = useMemo(
    () => ({
      tcw: props.tcw,
      sessionStore: props.sessionStore,
      backendUrl: props.backendUrl,
      selectionControllerRef: props.selectionControllerRef,
      onSelectionView: props.onSelectionView,
      onSelectionAuthFailure: props.onSelectionAuthFailure,
      memoryRef: props.memoryRef,
      onMemoryUpdated: props.onMemoryUpdated,
      onBackgroundUsageSettled: props.onBackgroundUsageSettled,
      activeThreadIdRef,
      agentEnabledRef,
      privateAccessRef,
      waitForInitialProbe,
      onAgentDelegationError: onDelegationError,
      getCreditLimitContext: props.getCreditLimitContext,
      prefetchActive: props.prefetchActive,
      meetingRetriever,
      meetingMessageRegistry,
      // ── Compaction deps (§D.3) ─────────────────────────────────────
      contextTokensFor: props.contextTokensFor,
      getPromotedCanvas: (threadId: string) => promotedCanvasForTurn(props.tcw, threadId),
      getCheckpoint: (threadId: string) => getLatestCompaction(props.tcw, threadId),
      appendCompaction: (threadId: string, coversThroughMessageId: string, summary: string) =>
        appendCompaction(props.tcw, threadId, coversThroughMessageId, summary),
      // Plain single-shot summarization (§C.9): bypasses the runtime exchange
      // ring, so it never writes thread storage / memory nor triggers extraction
      // (§F.3). max_tokens is hard-capped by the summary budget.
      summarize: ({ model, messages }: { model: string; messages: ChatMessage[] }) => {
        // Compaction is a real billed background call with NO pending visible
        // reply, so its credits bump the SESSION METER ONLY — never a badge
        // (edge case a). Fold once via aggregateTurnCredits so in-app usage
        // tracks the ledger; a 0-token/aborted summarize contributes 0.
        let folded = false;
        return completeChat({
          backendUrl: props.backendUrl,
          sessionStore: props.sessionStore,
          model,
          messages,
          maxTokens: COMPACTION_SUMMARY_MAX_TOKENS,
          onUsage: (usage) => {
            if (folded) return;
            folded = true;
            void getCachedRates(
              createBillingClient(props.backendUrl, props.sessionStore),
            )
              .then((rates) => {
                const m = rates.models.find((r) => r.id === model);
                if (!m) return;
                const { backgroundCredits } = aggregateTurnCredits(0, [
                  {
                    rates: m,
                    promptTokens: usage.promptTokens,
                    completionTokens: usage.completionTokens,
                  },
                ]);
                if (backgroundCredits > 0) {
                  emitReceipt(model, backgroundCredits, model);
                }
              })
              .catch(() => {
                // receipts are UI sugar; a rates failure must never surface
              });
          },
        });
      },
    }),
    [
      props.tcw,
      props.sessionStore,
      props.backendUrl,
      props.selectionControllerRef,
      props.onSelectionView,
      props.onSelectionAuthFailure,
      props.memoryRef,
      props.onMemoryUpdated,
      props.onBackgroundUsageSettled,
      props.contextTokensFor,
      props.getCreditLimitContext,
      props.prefetchActive,
      onDelegationError,
      waitForInitialProbe,
      meetingRetriever,
      meetingMessageRegistry,
      // activeThreadIdRef and agentEnabledRef are stable refs — omitted intentionally.
    ],
  );

  const runtime = useChatRuntime(deps);
  // File > New Chat in the desktop app starts a new thread here (lib/desktopMenu.ts).
  useEffect(() => setClassicNewChat(() => void runtime.threads.switchToNewThread()), [runtime]);
  // The Chats sheet (phones and tablets). A remount (an import's refresh)
  // starts it closed, and it closes itself once the Chats column shows.
  const [chatsOpen, setChatsOpen] = useState(false);
  const openChats = useCallback(() => setChatsOpen(true), []);
  const { size } = useSizeClass();
  const wide = size !== "compact";
  const model = props.selectionView.model;

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ReplicationFirstLoadSignal />
      <div className="grid h-full grid-cols-1 expanded:grid-cols-[272px_minmax(0,1fr)]">
        {/* The Chats column, always on screen from the expanded class. */}
        <aside className="hidden min-h-0 flex-col border-r border-border/70 expanded:flex">
          <ChatsPaneHeader title={<h2 className="font-display text-title-2">Chats</h2>} placement="column" />
          <ThreadList />
        </aside>
        <section className="relative flex min-h-0 min-w-0 flex-col">
          <ChatHeader
            onOpenChats={size === "expanded" ? undefined : openChats}
            recorder={props.headerRecorder}
            newChat={size !== "expanded"}
            verification={wide && model ? <ModelVerificationIndicator model={model} /> : undefined}
          />
          <div className="min-h-0 flex-1">
            <Thread
              tcw={props.tcw}
              selection={props.selectionView}
              onRetrySelection={() => props.selectionControllerRef.current?.retry()}
              onReload={() => props.selectionControllerRef.current?.reload()}
              composerToolbar={<>
                {props.composerToolbar}
                {webSearch ? <WebSearchToggle account={props.sessionStore.getAddress()} /> : null}
              </>}
            />
          </div>
          <ChatViewAgentEnablementBanner />
        </section>
      </div>
      <ChatsSheet open={chatsOpen} onOpenChange={setChatsOpen} settings={props.settings} />
    </AssistantRuntimeProvider>
  );
}
