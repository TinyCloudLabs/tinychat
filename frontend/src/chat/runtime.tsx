import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  RuntimeAdapterProvider,
  useAuiState,
  useLocalRuntime,
  useRemoteThreadListRuntime,
  type AssistantRuntime,
  type ExportedMessageRepository,
  type ExportedMessageRepositoryItem,
  type RemoteThreadListAdapter,
  type ThreadHistoryAdapter,
} from "@assistant-ui/react";
import { createAssistantStream } from "assistant-stream";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { SessionStore } from "@tinyboilerplate/client";
import type { AgentDelegationErrorCode } from "../lib/agentChatApi";
import type { MeetingTurnRetriever } from "../lib/meetingChat/retriever";
import {
  emitReceipt,
  type ChatMessage,
  type UsageInfo,
} from "../lib/chatApi";
import { completeExtractionChat } from "../lib/extractionChat";
import { createChatModelAdapter } from "./chatModelAdapter";
import type { CreditLimitContext } from "../lib/creditLimit";
import type { CompactionCheckpoint } from "./compaction";
import {
  appendMessage,
  deleteThread,
  getMemory,
  getThread,
  getThreadTitle,
  isKnownThreadId,
  isLocalThreadStorage,
  listThreads,
  memoryWriteGen,
  readMemoryCache,
  normalizeUserTitle,
  renameThread,
  setMemory,
  setThreadModel,
  subscribeThreadIndex,
  ThreadListLoadError,
  DEFAULT_MODEL,
  DEFAULT_TITLE,
  type ThreadDoc,
} from "../lib/threadStore";
import {
  deleteCanvas,
  isCanvasPromoted,
  loadCanvasState,
  notifyCanvasChanged,
  recordPromotedChatMessage,
} from "../lib/conversationCanvasStore";
import { activePathItems, type ConversationCanvas } from "./canvas/model";
import { historyPrefetch, setPrefetchFetcher } from "../lib/historyPrefetch";
import { afterFeedFirst } from "../lib/localFirst/requestLanes";
import { readThreadCopy, threadCopyFor } from "../lib/localFirst/threadCopy";
import { privateMemoryContext, runPrivateMemoryExtraction } from "./privateAgentMemory";
import type { PrivateAgentAccess } from "./useAgentEnablement";
import { pickExtractionModel } from "../lib/extractionModel";
import {
  aggregateTurnCredits,
  createBillingClient,
  getCachedRates as sharedGetCachedRates,
  getReceipt,
  setReceipt,
  splitCredits,
  type RatesResponse,
} from "../lib/billingApi";
import { setCompletion } from "../lib/completionStore";
import { getGatewayReceiptVerified, setGatewayReceiptVerified } from "../lib/gatewayReceiptStore";
import {
  ModelSelectionCoordinator,
  type ModelSelectionController,
  type SelectionView,
  type TurnOrigin,
} from "./modelSelection";
import {
  takePendingCompletion,
  takePendingReceipt,
  type MeetingMessageRegistry,
} from "./pendingHandoff";

/**
 * Per-call output cap on extraction. cl100k averages ~4 chars/token for
 * English prose, so the 4000-char doc budget can need ~1000 tokens; 1200
 * gives real headroom so the SSE stream never truncates mid-content and
 * persists a partial doc back to storage. Caps stream length on verbose
 * models.
 */
const MEMORY_EXTRACTION_MAX_TOKENS = 1200;

export interface ChatRuntimeDeps {
  tcw: TinyCloudWeb;
  sessionStore: SessionStore;
  backendUrl: string;
  selectionControllerRef: React.MutableRefObject<ModelSelectionController | null>;
  onSelectionView: (view: SelectionView) => void;
  onSelectionAuthFailure?: () => void;
  /**
   * Live ref to the latest known memory doc for the active space. Read at
   * model-context request time so freshly-extracted memory shows up on the
   * NEXT turn without re-mounting the runtime. The MemoryPanel and the
   * background extraction both write through `setMemoryRef` below.
   */
  memoryRef: React.MutableRefObject<string | null>;
  /**
   * Called when extraction writes back a new doc (lets the panel re-render).
   * `null` represents a cleared doc; a string carries the latest content.
   */
  onMemoryUpdated?: (doc: string | null) => void;
  /** Reconcile the status chip after a background extraction charge settles. */
  onBackgroundUsageSettled?: () => void | Promise<void>;
  /**
   * Written by the per-thread Provider during render so the adapter's run()
   * can read the active thread id as roomId without prop-drilling.
   */
  activeThreadIdRef: React.MutableRefObject<string | null>;
  /**
   * True when the agent (tool-calling) path is enabled for this session.
   * Written by useAgentEnablement (C3) after a successful ensureAgentSession.
   * Read by the adapter at request time to branch streamAgentChat vs streamChat.
   */
  agentEnabledRef: React.MutableRefObject<boolean>;
  privateAccessRef: React.MutableRefObject<PrivateAgentAccess>;
  /** Wait for the initial access probe before a turn snapshots its route and grant. */
  waitForInitialProbe?: (signal: AbortSignal) => Promise<void>;
  /** Surfaces a streamed private-tool delegation failure to reconnect UI. */
  onAgentDelegationError?: (code: AgentDelegationErrorCode) => void;
  /** Plan name and reset time for the "out of credits" message; absent in harnesses. */
  getCreditLimitContext?: () => CreditLimitContext;
  /**
   * Whether Classic Chat is currently visible to the user (default true).
   * When false (e.g. while on Feed or Bots view), background thread history
   * prefetching pauses so inactive chats do not fan out SQL invokes.
   */
  prefetchActive?: boolean;
  /** One mounted, browser-only meeting retriever with ephemeral thread state. */
  meetingRetriever?: MeetingTurnRetriever;
  meetingMessageRegistry: MeetingMessageRegistry;
  // ── Compaction deps (§D.3): injected so the adapter stays unit-testable. ──
  /** Latest chain-checkpoint for a thread (or null). */
  getCheckpoint: (threadId: string) => Promise<CompactionCheckpoint | null>;
  /** Append a compaction checkpoint (INSERT-only) and return it. */
  appendCompaction: (
    threadId: string,
    coversThroughMessageId: string,
    summary: string,
  ) => Promise<CompactionCheckpoint>;
  /** Single-shot summarization wrapping the plain streamChat (max_tokens capped). */
  summarize: (opts: { model: string; messages: ChatMessage[] }) => Promise<string>;
  /** Context window (tokens) for a model, falling back to DEFAULT_CONTEXT_TOKENS. */
  contextTokensFor: (modelId: string) => number;
  /** The Canvas of a chat switched to Conversation Canvas; null for every other chat. */
  getPromotedCanvas?: (threadId: string) => Promise<ConversationCanvas | null>;
}

// ── Receipt + completion handoff (per-thread; see pendingHandoff.ts) ──
//
// The receipt re-derives the charge from public data (rates + the SSE usage
// chunk) — see spec §5.3 — and the completion id wires the verification badge.
// Both are captured in `run()` and consumed in the next assistant `append()`.
// They are keyed PER THREAD (ST4) so two threads' interleaved stream finishes
// can never cross-contaminate each other's message metadata.

function getCachedRates(deps: ChatRuntimeDeps): Promise<RatesResponse> {
  // Delegate to the shared session cache in billingApi so the visible receipt
  // path and the background-credit fold read the exact same catalog. The client
  // is cheap to build; the cache dedupes the actual fetch.
  return sharedGetCachedRates(
    createBillingClient(deps.backendUrl, deps.sessionStore),
  );
}

/**
 * Fold a background billed call's usage (memory extraction) into the
 * just-finished turn: bump the meter by the background credits and, when a
 * visible reply badge exists, fold those credits into its output-side total so
 * the badge shows the FULL turn cost (visible + upkeep). Edge cases per plan:
 *
 *  - 0-token / aborted usage ⇒ no credits ⇒ no-op (creditsFor returns 0).
 *  - No pending visible reply (no badge for the assistant id) ⇒ meter bump
 *    only, no badge mutation.
 *  - Single fold per background call — the caller passes a one-shot guard.
 *
 * Never throws into the stream: rates/lookup failures silently skip (UI sugar).
 */
export async function foldBackgroundCredits(
  deps: ChatRuntimeDeps,
  modelId: string,
  usage: UsageInfo,
  turn: { assistantMessageId?: string; userMessageId?: string },
  ratesOverride?: RatesResponse,
): Promise<void> {
  // 0-token usage bills nothing (creditsFor → 0); ignore before touching rates.
  if (usage.promptTokens <= 0 && usage.completionTokens <= 0) return;
  try {
    const rates = ratesOverride ?? await getCachedRates(deps);
    const m = rates.models.find((r) => r.id === modelId);
    if (!m) return; // unknown model in catalog — skip (never the source of truth)
    // Visible reply total = the two footers already set by computeReceipt.
    const inputEntry = turn.userMessageId ? getReceipt(turn.userMessageId) : undefined;
    const outputEntry = turn.assistantMessageId
      ? getReceipt(turn.assistantMessageId)
      : undefined;
    const visibleTotal = (inputEntry?.credits ?? 0) + (outputEntry?.credits ?? 0);
    const { backgroundCredits } = aggregateTurnCredits(visibleTotal, [
      {
        rates: m,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
      },
    ]);
    if (backgroundCredits <= 0) return;
    // (4) Meter: emit a receipt event carrying ONLY the background credits so
    // App.tsx's optimistic usage bump tracks the ledger (the visible reply
    // already emitted its own total). App ignores the messageId.
    emitReceipt(turn.assistantMessageId ?? modelId, backgroundCredits, modelId);
    // (3) Badge: fold the background credits into the reply's output-side
    // total so the footer shows the full turn cost. Skip when there's no
    // pending visible reply (edge case a) — meter bump above already landed.
    if (turn.assistantMessageId && outputEntry) {
      setReceipt(
        turn.assistantMessageId,
        outputEntry.credits + backgroundCredits,
        "output",
        true, // includesUpkeep — labels the extra neutrally in the footer
      );
    }
    await deps.onBackgroundUsageSettled?.();
  } catch {
    // receipts are UI sugar; a rates/status failure must never surface to chat
  }
}

// ── ChatModelAdapter (transport to the backend SSE proxy) ────────────
//
// Imported from chatModelAdapter.ts (extracted so it can be unit-tested
// without @assistant-ui/react's DOM dependency). The adapter reads all live
// values off refs at call time; the memo below stays stable for the lifetime.
// C1: branches between plain streamChat and agent streamAgentChat.
// C2: passes activeThreadIdRef.current as roomId on the agent path.
// C4: wires onToolActivity → toolActivityStore (cleared at turn end).

// ── Per-thread ThreadHistoryAdapter (TinyCloud KV) ───────────────────

/**
 * Pluck plain text from a stored message item's content parts. Mirrors
 * `messageText` above but takes the persisted `StoredMessageItem` shape
 * (each part is the same `{type, text}` object on the wire, but typed
 * loosely so we don't pull the persisted-item types in).
 */
function storedItemText(item: ExportedMessageRepositoryItem): string {
  const parts = (item.message?.content ?? []) as readonly unknown[];
  return parts
    .map((part) => {
      const p = part as { type?: string; text?: string };
      return p.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .join("");
}

/**
 * Persisted-receipt shape stored at the TOP LEVEL of an assistant message item
 * (sibling of `message`, never inside it — assistant-ui's MessageRepository.import
 * only reads `message`/`parentId` and ignores extra item fields, so this rides
 * along harmlessly). On reload, `load()` rehydrates the in-session store from it.
 */
interface PersistedReceipt {
  input: number;
  output: number;
  total: number;
  /** Id of the user message that opened the exchange (carries the input share). */
  userMessageId?: string;
  modelId: string;
}

/** True when `v` is a structurally valid PersistedReceipt. */
function isPersistedReceipt(v: unknown): v is PersistedReceipt {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.input === "number" &&
    typeof r.output === "number" &&
    typeof r.total === "number" &&
    typeof r.modelId === "string"
  );
}

/** Max time we'll wait for the receipt computation before persisting WITHOUT it. */
const RECEIPT_COMPUTE_TIMEOUT_MS = 1500;

/**
 * Build the assistant-ui repository from a stored ThreadDoc. Shared by the
 * prefetch-cache-hit path and the on-demand fetch path so both rehydrate
 * receipts and rebuild the parent chain identically.
 *
 * Chat is linear (no branching). Rebuild a valid parent chain from the stored
 * order so MessageRepository.import never throws "parent not found" on
 * partial/legacy data. Drop any item lacking a message id.
 */
function repositoryFromDoc(doc: Pick<ThreadDoc, "messages">): ExportedMessageRepository {
  const valid = doc.messages.filter(
    (it) => typeof (it.message as { id?: unknown })?.id === "string",
  );
  if (valid.length === 0) return { messages: [] };
  // Rehydrate the in-session receipt store from any persisted receipts so the
  // per-message footers reappear after a reload. Do NOT emitReceipt here — that
  // would re-bump the usage meter for historical messages. The extra top-level
  // `receipt` field is ignored by MessageRepository.import (it only destructures
  // `message`/`parentId`), so we can leave it on the items handed back.
  for (const item of valid) {
    if ((item as { gatewayReceiptVerified?: unknown }).gatewayReceiptVerified === true) {
      setGatewayReceiptVerified((item.message as { id: string }).id);
    }
    const receipt = (item as { receipt?: unknown }).receipt;
    if (!isPersistedReceipt(receipt)) continue;
    const assistantId = (item.message as { id: string }).id;
    if (typeof receipt.userMessageId === "string") {
      setReceipt(receipt.userMessageId, receipt.input, "input");
    }
    setReceipt(assistantId, receipt.output, "output");
  }
  const messages = valid.map((item, i) => ({
    ...item,
    parentId: i === 0 ? null : (valid[i - 1].message as { id: string }).id,
  }));
  const headId = (valid[valid.length - 1].message as { id: string }).id;
  return { headId, messages };
}

/** The Canvas active branch as the chat shows it (the same items the chat history holds). */
export function repositoryFromCanvas(canvas: ConversationCanvas): ExportedMessageRepository {
  return repositoryFromDoc({ messages: activePathItems(canvas) });
}

/**
 * Build the per-thread persistence adapter. Exported for the runtime privacy
 * contract test; callers must still construct it only at the mounted runtime
 * boundary below.
 */
export function createHistoryAdapter(
  tcw: TinyCloudWeb,
  threadId: string,
  selection: ModelSelectionCoordinator,
  /**
   * Triggered fire-and-forget after every assistant-turn append. Carries the
   * turn's message ids so a background call's billed usage can be folded back
   * onto the just-finished reply's badge (see `foldBackgroundCredits`).
   */
  onAssistantTurn: (
    exchange: ChatMessage[],
    turn: { assistantMessageId?: string; userMessageId?: string },
    origin: TurnOrigin,
    access?: PrivateAgentAccess,
  ) => void,
  /**
   * Computes the input/output split receipt for an assistant turn, applies it
   * to the in-session store (setReceipt both sides + emitReceipt once), and
   * resolves with the persistable receipt shape — or null when there's nothing
   * to record (no pending usage, unknown model, rates failure). Resolves fast
   * once rates are session-cached (the first call primes the cache). Called
   * BEFORE persistence so the result can be embedded in the stored item.
   */
  computeReceipt?: (
    messageId: string,
    userMessageId?: string,
  ) => Promise<PersistedReceipt | null>,
  meetingMessageRegistry?: MeetingMessageRegistry,
  privateAccessRef?: React.MutableRefObject<PrivateAgentAccess>,
): ThreadHistoryAdapter {
  // Per-thread rolling 2-item ring of the most recent user/assistant exchange.
  // Owned by the adapter (one ring per active thread instance) so a thread
  // switch can never feed extraction a stale exchange from a prior thread.
  const userTexts = new Map<string, string>();
  // Id of the most recently appended user message — paired with the assistant
  // message id below to register the split receipt (input vs. output share).
  let lastUserMessageId: string | undefined;
  // Admission (captured origin) of the most recent user message. Assigned
  // synchronously at that append's entry, so the reply that follows always
  // correlates with its own turn — including one whose admission failed.
  let lastTurn: Promise<TurnOrigin> | undefined;
  let lastPrivateAccess: PrivateAgentAccess | undefined;
  // Writes run in assistant-ui's append() order. run() streams before the user
  // message is saved, so a turn can end (Stop, a stream error) while its prompt
  // is still being written; without this chain the reply, or the next prompt,
  // could reach SQL first and take an earlier position. A slot is claimed
  // synchronously at append() entry; a failed slot does not block later ones.
  let persistTail: Promise<void> = Promise.resolve();
  const inOrder = (work: () => Promise<void>): Promise<void> => {
    const slot = persistTail.then(work);
    persistTail = slot.then(() => undefined, () => undefined);
    return slot;
  };
  return {
    async load(): Promise<ExportedMessageRepository> {
      // Brand-new threads have nothing persisted, but the runtime still fires
      // load() for them and keeps `thread.isLoading` on until it resolves —
      // which hides the welcome screen behind the in-flight SQL (~2-6s on
      // boot). A warm thread-index cache that does NOT contain this id proves
      // the thread was never persisted, so resolve instantly without I/O.
      //
      // PRECEDENCE: this membership short-circuit MUST stay FIRST — instant
      // new-chat (requirement #1) outranks every freshness path below.
      if (isKnownThreadId(tcw, threadId) === false) return { messages: [] };
      // Prefetched this session? Render from the in-memory cache instantly and
      // kick a background refresh of just this thread (promote dedupes against
      // any in-flight fetch — never double-fetches) so a re-open is fresh.
      const cached = historyPrefetch.get(threadId);
      if (cached) {
        void historyPrefetch.promote(threadId);
        return repositoryFromDoc(cached);
      }
      // Miss: promote to the front of the queue and await its fetch (the
      // HistorySkeleton shows meanwhile — acceptable and expected). The queue's
      // fetcher is `getThread`, so this is equivalent to a direct read but goes
      // through the single sequential pipe (concurrency-1 constraint).
      const doc = await historyPrefetch.promote(threadId);
      if (!doc) return { messages: [] };
      return repositoryFromDoc(doc);
    },
    async append(item: ExportedMessageRepositoryItem): Promise<void> {
      const role = item.message?.role;
      const id = (item.message as { id?: unknown })?.id;
      // Peek before persistence so a failed append retains the classification
      // for its retry. It never becomes part of `item`.
      const meetingTurn = role === "assistant" && typeof id === "string" && meetingMessageRegistry
        ? meetingMessageRegistry.resolveAssistant({
            threadId,
            assistantMessageId: id,
            userMessageId: lastUserMessageId ?? "",
          })
        : false;

      // The chat history stays the one history every reader uses. A chat
      // switched to Canvas also records the message in its Canvas first
      // (additive, so a Canvas failure saves nothing and overwrites nothing);
      // other chats never touch Canvas.
      const persist = async (model: TurnOrigin["model"]) => {
        const recorded = await recordPromotedChatMessage(tcw, threadId, item);
        await appendMessage(tcw, threadId, item, model);
        if (recorded) notifyCanvasChanged(threadId);
      };

      if (role === "user") {
        lastPrivateAccess = privateAccessRef?.current;
        lastUserMessageId = typeof id === "string" ? id : undefined;
        if (!lastUserMessageId) {
          lastTurn = undefined;
          throw new Error("Cannot persist a user message without an id.");
        }
        // Admit at entry, outside the write chain: run() shares this capture,
        // and a turn active at admission keeps its save even if earlier writes
        // are still pending when the user navigates away.
        const admitted = selection.beginTurn(threadId, lastUserMessageId).then((origin) => {
          selection.assertActive(origin);
          return origin;
        });
        // Observed by the slot below and by the reply's append; this only stops
        // a rejection from being reported while an earlier slot is running.
        void admitted.catch(() => undefined);
        lastTurn = admitted;
        return inOrder(async () => {
          const origin = await admitted;
          const firstInsert = selection.needsFirstInsert(origin);
          const retryFirstInsert = firstInsert
            ? () => persist(origin.model)
            : undefined;
          if (firstInsert) selection.markFirstAppend(origin, true, false, retryFirstInsert);
          try {
            await persist(origin.model);
            if (firstInsert) selection.markFirstAppend(origin, false);
            selection.confirmAppend(origin, true);
          } catch (error) {
            selection.confirmAppend(origin, false);
            if (firstInsert) selection.markFirstAppend(origin, false, true, retryFirstInsert);
            throw error;
          }
          const text = storedItemText(item);
          if (text) userTexts.set(origin.turnId, text);
        });
      }

      const turn = lastTurn;
      const turnUserMessageId = lastUserMessageId;
      const turnPrivateAccess = lastPrivateAccess;
      if (!turn) {
        // assistant-ui also appends its error reply after a blocked/cancelled
        // run. Such a reply must not create the missing first row or extract.
        if (role === "assistant") return;
        throw new Error("Cannot persist a message without a captured turn origin.");
      }

      // Receipt hooks run at ENTRY, before persistence. The receipt only needs
      // the message ids — and `await appendMessage` is the wrong thing to gate
      // on: TinyCloud SQL calls are ~2s each and are known to DROP responses
      // under concurrency (same infra bug as the thread-list flashing fix), so
      // code below the await can run many seconds late or never. Verified live:
      // the post-await path never ran while the stream + ids were all ready.
      // That now includes the wait for this turn's user-message save (the slot
      // below), so neither hook waits for it. A pending receipt exists only for
      // a reply that streamed, i.e. one that was billed whether or not its
      // prompt is later saved.
      let receipt: Promise<PersistedReceipt | null> = Promise.resolve(null);
      if (role === "assistant" && typeof id === "string" && computeReceipt) {
        // Compute the receipt (which also applies the live in-session store
        // footers + the single usage-bump emit) BEFORE persisting, so we can
        // embed it in the stored item. Race against a short timeout so a slow
        // rates fetch never blocks persistence: on timeout we persist WITHOUT
        // the receipt (the in-session footers still appear live this session;
        // they just won't survive reload — acceptable). Rates are session-cached
        // after the first call, so this normally resolves in microseconds.
        receipt = Promise.race([
          computeReceipt(id, turnUserMessageId).catch(() => null),
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), RECEIPT_COMPUTE_TIMEOUT_MS),
          ),
        ]);
      }

      // Key the streamed completion id to this assistant message so the
      // verification badge can call verify(completionId, { model }). Read-and-
      // clear the single pending slot; never blocks persistence.
      if (role === "assistant" && typeof id === "string") {
        const pending = takePendingCompletion(id);
        if (pending) {
          setCompletion(id, {
            completionId: pending.completionId,
            model: pending.model,
          });
        }
      }

      return inOrder(async () => {
        let origin: TurnOrigin;
        try {
          origin = await turn;
        } catch (error) {
          if (role === "assistant") return;
          throw error;
        }
        // The user message's slot has settled (it is earlier in the chain). A
        // reply is persisted only after its prompt is: never a missing first
        // row, never an orphaned reply ahead of its prompt.
        if (role === "assistant" && !selection.isAppendSaved(origin)) return;

        // A grounded reply can echo transcript evidence. Keep every applicable
        // meeting reply transient so neither history nor later compaction can
        // receive raw meeting text.
        if (role === "assistant" && meetingTurn) return;

        const persistedReceipt = await receipt;
        if (persistedReceipt) {
          // Attach to the TOP-LEVEL item (sibling of `message`) — NOT inside
          // item.message, which assistant-ui's repository import inspects.
          (item as { receipt?: PersistedReceipt }).receipt = persistedReceipt;
        }
        // The backend confirmed this reply's receipt while it streamed: kept beside the message so its mark is there
        // after a reload. A reply without the confirmation is saved without it.
        if (role === "assistant" && typeof id === "string" && getGatewayReceiptVerified(id)) {
          (item as { gatewayReceiptVerified?: true }).gatewayReceiptVerified = true;
        }
        await persist(origin.model);

        if (role !== "assistant") return;
        const text = storedItemText(item);
        if (privateAccessRef && (!turnPrivateAccess?.active || privateAccessRef.current !== turnPrivateAccess || origin.signal.aborted)) return;
        const userText = userTexts.get(origin.turnId);
        const exchange: ChatMessage[] = [
          ...(userText ? [{ role: "user" as const, content: userText }] : []),
          ...(text ? [{ role: "assistant" as const, content: text }] : []),
        ];
        onAssistantTurn(exchange, {
          assistantMessageId: typeof id === "string" ? id : undefined,
          userMessageId: origin.turnId,
        }, origin, turnPrivateAccess);
      });
    },
  };
}

// ── RemoteThreadListAdapter (sidebar, backed by KV docs) ─────────────
//
// `unstable_Provider` injects the per-thread history adapter for whichever
// thread is currently active (read via `useAuiState`).

function useThreadListAdapter(
  deps: ChatRuntimeDeps,
  selection: ModelSelectionCoordinator,
  reloadList: () => void,
): RemoteThreadListAdapter {
  const { tcw } = deps;
  const depsRef = useRef(deps);
  depsRef.current = deps;

  // Point the prefetch queue at this session's `getThread` and this account's
  // device copy of chat histories. Bound during render (not in an effect) so
  // the fetcher is in place before assistant-ui ever calls the history
  // adapter's load() — otherwise a miss could fetch through a stale/default
  // fetcher. Re-binds only when the account (tcw) changes. The device copy is
  // loaded into the cache at once, so a copied thread opens without a request.
  const fetcherTcwRef = useRef<TinyCloudWeb | null>(null);
  if (fetcherTcwRef.current !== tcw) {
    fetcherTcwRef.current = tcw;
    const account = !isLocalThreadStorage(tcw) && typeof tcw.did === "string" && tcw.did ? tcw.did : null;
    setPrefetchFetcher((id, lane) => getThread(tcw, id, undefined, lane), account ? threadCopyFor(account) : null);
    if (account) {
      void readThreadCopy(account).then((docs) => {
        if (fetcherTcwRef.current === tcw) historyPrefetch.hydrate(docs);
      });
    }
  }

  const onAssistantTurn = useCallback(
    (
      exchange: ChatMessage[],
      turn: { assistantMessageId?: string; userMessageId?: string },
      origin: TurnOrigin,
      access?: PrivateAgentAccess,
    ) => {
      const d = depsRef.current;
      if (!access?.active || d.privateAccessRef.current !== access || d.tcw !== origin.tcw || origin.signal.aborted) return;
      const extractionModel = pickExtractionModel(origin.model);
      // One fold per background call — a double-fire guard so the meter/badge
      // can never count this extraction twice (edge case c).
      let folded = false;
      void runPrivateMemoryExtraction(d.privateAccessRef, exchange, {
        complete: (messages, opts) =>
          completeExtractionChat({
            backendUrl: d.backendUrl,
            sessionStore: d.sessionStore,
            model: extractionModel,
            messages,
            maxTokens: MEMORY_EXTRACTION_MAX_TOKENS,
            abortSignal: opts?.abortSignal,
            onUsage: (usage) => {
              if (folded) return;
              folded = true;
              void foldBackgroundCredits(d, extractionModel, usage, turn);
            },
          }),
        getDoc: async () => {
          // Read the originating space even if navigation or sign-out changed
          // the shared UI memory ref while the assistant append was pending.
          return getMemory(origin.tcw);
        },
        setDoc: async (next) => {
          await setMemory(origin.tcw, next);
          if (depsRef.current.tcw === origin.tcw && d.privateAccessRef.current === access) {
            depsRef.current.memoryRef.current = next;
            depsRef.current.onMemoryUpdated?.(next);
          }
        },
        writeGen: memoryWriteGen,
      }, () => depsRef.current.tcw === origin.tcw && !origin.signal.aborted);
    },
    [],
  );

  const computeReceipt = useCallback(
    async (
      messageId: string,
      userMessageId?: string,
    ): Promise<PersistedReceipt | null> => {
      const d = depsRef.current;
      const pending = takePendingReceipt(messageId);
      if (!pending) return null;
      // On any failure (rates fetch, unknown model in catalog) we silently skip
      // the receipt; it's UI sugar, not the accounting source of truth. This is
      // awaited by append() (raced against a timeout), so it must never throw.
      try {
        const rates = await getCachedRates(d);
        const m = rates.models.find((r) => r.id === pending.modelId);
        if (!m) return null;
        // Split the charged total into input/output shares. The two footers
        // always sum to `total` (see splitCredits). Store the input share on
        // the user message and the output share on the assistant message.
        const { total, inputCredits, outputCredits } = splitCredits(
          m,
          pending.usage.promptTokens,
          pending.usage.completionTokens,
        );
        if (userMessageId) setReceipt(userMessageId, inputCredits, "input");
        setReceipt(messageId, outputCredits, "output");
        // Emit ONE receipt event carrying the TOTAL so App.tsx's optimistic
        // usage bump counts the charge exactly once (never per-side). The
        // store already holds both per-message footers; this event is only
        // the meter bump, keyed on the assistant message id.
        emitReceipt(messageId, total, pending.modelId);
        // Return the persistable shape so append() can embed it in the stored
        // item (survives reload). load() rehydrates the store from it but does
        // NOT re-emit (no historical usage-bump).
        return {
          input: inputCredits,
          output: outputCredits,
          total,
          userMessageId,
          modelId: pending.modelId,
        };
      } catch {
        return null;
      }
    },
    [],
  );

  const Provider = useCallback(
    function ThreadAdapterProvider({ children }: { children?: React.ReactNode }) {
      // A new thread has a stable local `id` (e.g. __LOCALID_…) but no
      // `remoteId` until `initialize` resolves one. The first user message is
      // appended BEFORE that resolution, so keying history on `remoteId` alone
      // routes it to an empty key (a shared garbage doc) while the assistant
      // reply lands under the real id — splitting one chat across two docs and
      // spawning title-less "New chat" orphans. Our `initialize` echoes the
      // local id back as the remoteId, so `remoteId ?? id` is stable for the
      // whole thread lifecycle and keeps every message in one doc.
      const threadId = useAuiState(
        (s) => s.threadListItem.remoteId ?? s.threadListItem.id,
      ) as string;
      const threadStatus = useAuiState((s) => s.threadListItem.status) as string;
      const isMain = useAuiState((s) => s.threads.mainThreadId === s.threadListItem.id);

      // C2: write the active thread id into the shared ref so the adapter's
      // run() can read it as roomId. Mirror the fetcherTcwRef pattern: update
      // during render, no effect needed (the ref assignment is synchronous and
      // safe in render — not state, not a DOM side-effect).
      if (isMain) depsRef.current.activeThreadIdRef.current = threadId;

      const activeTcw = depsRef.current.tcw;
      const history = useMemo<ThreadHistoryAdapter>(
        () =>
          createHistoryAdapter(
            activeTcw,
            threadId,
            selection,
            onAssistantTurn,
            computeReceipt,
            depsRef.current.meetingMessageRegistry,
            depsRef.current.privateAccessRef,
          ),
        [activeTcw, threadId, onAssistantTurn, computeReceipt],
      );

      // Establish the activation/restoration barrier during render. This runs
      // before effects and therefore also protects an immediate programmatic send.
      if (isMain) selection.activate(threadId, threadStatus === "new" ? "new" : "existing");

      const adapters = useMemo(() => ({ history }), [history]);
      return <RuntimeAdapterProvider adapters={adapters}>{children}</RuntimeAdapterProvider>;
    },
    [],
  );

  return useMemo<RemoteThreadListAdapter>(
    () => ({
      async list() {
        // The chat list never waits on the Canvas settings read: the cached
        // list paints at once. The read starts here (after the Feed's first
        // load on a Feed open) so the first send or Canvas view finds it
        // loaded; those await it (and retry a failure).
        void afterFeedFirst(() => loadCanvasState(tcw)).catch(() => {});
        let summaries;
        try {
          summaries = await listThreads(tcw);
        } catch (err) {
          // A failed load is shown by the sidebar as an error with a retry
          // (threadStore's load state), never as "No chats yet". Hand the
          // adapter nothing, and do not reset the known-thread set.
          if (err instanceof ThreadListLoadError) return { threads: [] };
          throw err;
        }
        selection.setKnownThreadIds(summaries.map((thread) => thread.id));
        return {
          threads: summaries.map((t) => ({
            status: "regular" as const,
            remoteId: t.id,
            title: t.title || DEFAULT_TITLE,
          })),
        };
      },
      async initialize(threadId: string) {
        // Do NOT persist here. Writing an empty doc on initialize spawns
        // orphan "New chat" entries (the runtime initializes a thread before
        // any message is sent). The KV doc is created lazily by appendMessage
        // on the first real message, so an empty thread never hits storage.
        await selection.initialize(threadId);
        return { remoteId: threadId, externalId: undefined };
      },
      async rename(remoteId: string, newTitle: string) {
        await renameThread(tcw, remoteId, newTitle);
        // A cleared title returns to the auto title, which the list only knows
        // from the store. The optimistic row carries the text typed (empty)
        // until this call settles, so reload once it has.
        if (!normalizeUserTitle(newTitle)) setTimeout(reloadList, 0);
      },
      async archive() {
        // Archiving is not surfaced in the UI; no-op.
      },
      async unarchive() {
        // no-op
      },
      async delete(remoteId: string) {
        if (await isCanvasPromoted(tcw, remoteId)) await deleteCanvas(tcw, remoteId);
        await deleteThread(tcw, remoteId);
      },
      async generateTitle(remoteId: string) {
        // Titles are derived & persisted in the store from the first user
        // message. assistant-ui's RemoteThreadList calls this once after the
        // first run and optimistically applies the emitted text as the sidebar
        // title (instant, no list() refresh). So read the persisted title and
        // emit it as one text chunk. Guard against the default so a non-text
        // first message (no derived title) leaves the optimistic title as-is.
        const title = await getThreadTitle(tcw, remoteId).catch(() => null);
        return createAssistantStream((controller) => {
          if (title && title !== DEFAULT_TITLE) {
            controller.appendText(title);
          }
        });
      },
      async fetch(threadId: string) {
        const doc = await getThread(tcw, threadId);
        return {
          status: "regular" as const,
          remoteId: threadId,
          title: doc?.title || DEFAULT_TITLE,
        };
      },
      unstable_Provider: Provider,
    }),
    [tcw, Provider, selection, reloadList],
  );
}

/**
 * Wires the chat model transport + per-thread KV persistence + sidebar list
 * into a single assistant-ui runtime.
 *
 * One selection coordinator gates history and inference and captures each
 * turn's model and origin. Only the committed main thread updates the picker.
 */
export function useChatRuntime(deps: ChatRuntimeDeps): AssistantRuntime {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const selectionRef = useRef<ModelSelectionCoordinator | null>(null);
  if (selectionRef.current === null) {
    selectionRef.current = new ModelSelectionCoordinator({
      tcw: deps.tcw,
      backendUrl: deps.backendUrl,
      sessionStore: deps.sessionStore,
      onView: (view) => depsRef.current.onSelectionView(view),
      onAuthFailure: () => depsRef.current.onSelectionAuthFailure?.(),
    });
  }
  const selection = selectionRef.current;
  deps.selectionControllerRef.current = selection;
  const reloadListRef = useRef<() => void>(() => {});
  const reloadList = useCallback(() => reloadListRef.current(), []);
  const adapter = useThreadListAdapter(deps, selection, reloadList);

  const mountGeneration = useRef(0);
  useEffect(() => {
    const generation = ++mountGeneration.current;
    selection.resume();
    depsRef.current.selectionControllerRef.current = selection;
    return () => {
      // React Strict Mode replays effects synchronously. Defer disposal one
      // microtask so its replay shares the same lookup and deferred choice.
      queueMicrotask(() => {
        if (mountGeneration.current !== generation) return;
        selection.dispose();
        if (depsRef.current.selectionControllerRef.current === selection) {
          depsRef.current.selectionControllerRef.current = null;
        }
      });
    };
  }, [selection]);

  const chatModel = useMemo(
    () => createChatModelAdapter({ ...depsRef.current, selection }),
    // Access changes replace the ephemeral browser meeting selection state.
    [selection, deps.meetingRetriever],
  );

  const runtime = useRemoteThreadListRuntime({
    runtimeHook: function RuntimeHook() {
      // History is injected per-thread via RuntimeAdapterProvider in the
      // adapter's unstable_Provider; useLocalRuntime reads it from context.
      return useLocalRuntime(chatModel);
    },
    adapter,
  });

  // Never reload the list under a running stream (see the sidebar refresh below).
  reloadListRef.current = () => {
    if (!runtime.thread.getState().isRunning) void runtime.threads.reload();
  };

  // assistant-ui retains inactive providers. Only the committed main thread
  // owns activation; this subscription establishes the barrier synchronously
  // before a switch promise resolves (including a return to a mounted thread).
  useEffect(() => {
    const activateMain = () => {
      const item = runtime.threads.mainItem.getState();
      const id = item.remoteId ?? item.id;
      depsRef.current.activeThreadIdRef.current = id;
      selection.activate(id, item.status === "new" ? "new" : "existing");
    };
    activateMain();
    return runtime.threads.subscribe(activateMain);
  }, [runtime, selection]);

  // Keep background history prefetch draining only while Classic Chat is active.
  // Queued thread ids remain buffered and resume as soon as the user opens Chat;
  // foreground `promote` reads are never paused.
  const prefetchActive = deps.prefetchActive ?? true;
  useEffect(() => {
    historyPrefetch.setDrainEnabled(prefetchActive);
  }, [prefetchActive]);
  useEffect(() => () => {
    historyPrefetch.setDrainEnabled(true);
  }, []);

  // Sidebar freshness + background history prefetch.
  //
  // When the thread-list cache lands a list that differs from what's rendered
  // (the boot revalidate, or a mutation), threadStore fires subscribeThreadIndex.
  // We then (a) enqueue every known thread for newest-first background prefetch
  // (excluding the active one — it loads via the normal path), and (b) refresh
  // the assistant-ui thread list so the sidebar converges to server truth.
  //
  // Refresh mechanism: `runtime.threads.reload()` — the supported assistant-ui
  // API that re-calls the list adapter WITHOUT remounting and preserves the
  // active thread selection (guardrail C.3; C.2's remount concern is moot).
  // Guardrails C.1/C.4: never reload while a stream is running — defer until it
  // ends (the thread subscription flushes the pending refresh then).
  useEffect(() => {
    let pendingRefresh = false;

    const flushIfSafe = () => {
      if (!pendingRefresh) return;
      // C.1: never refresh while an assistant message stream is running.
      if (runtime.thread.getState().isRunning) return;
      pendingRefresh = false;
      void runtime.threads.reload();
    };

    const unsubIndex = subscribeThreadIndex((summaries, changed) => {
      // Wait-for-boot-critical-reads is already satisfied: this fires only after
      // listThreads' revalidate (or a mutation) has resolved. Enqueue newest-
      // first; the queue copies one at a time in the background lane, and
      // skips threads whose local copy matches the list's updatedAt.
      // NOT gated on `changed`: a typical boot revalidates to an UNCHANGED
      // list, and the copy still has to fill in what this device lacks.
      const activeId = runtime.thread.getState().threadId;
      historyPrefetch.enqueueAll(
        summaries.map((s) => s.id).filter((id) => id !== activeId),
        new Map(summaries.map((s) => [s.id, s.updatedAt])),
      );
      // The sidebar reload IS gated on `changed` — identical lists never
      // trigger a needless refetch (and never risk the C.1 defer path).
      if (changed) {
        pendingRefresh = true;
        flushIfSafe();
      }
    });

    // A stream ending (or any active-thread state change) is the safe moment to
    // flush a refresh we deferred under guardrail C.1.
    const unsubRun = runtime.thread.subscribe(flushIfSafe);

    return () => {
      unsubIndex();
      unsubRun();
    };
  }, [runtime]);

  // Register the memory model-context provider on the top-level runtime.
  // The provider reads the live memoryRef at request time, so a freshly
  // extracted doc shows up on the NEXT turn without re-mounting anything.
  useEffect(() => {
    return runtime.registerModelContextProvider({
      getModelContext: () => ({ system: privateMemoryContext(depsRef.current.privateAccessRef, depsRef.current.memoryRef.current) }),
    });
  }, [runtime]);

  // Reconcile the in-memory ref from SQL once per space — instant paint
  // already happened from the readMemoryCache call in App, but the SQL row
  // is the source of truth (another device may have edited it).
  // Race guard: snapshot memoryWriteGen before the read; if a write
  // (extraction or save) happened during the round-trip, skip the assignment
  // so the stale SQL value can't roll back a newer ref.
  useEffect(() => {
    let cancelled = false;
    const access = deps.privateAccessRef.current;
    if (!access.active) return;
    const startGen = memoryWriteGen();
    (async () => {
      const sqlDoc = await afterFeedFirst(() => getMemory(deps.tcw)).catch(() => null);
      if (cancelled || deps.privateAccessRef.current !== access) return;
      if (
        sqlDoc !== null
        && sqlDoc !== deps.memoryRef.current
        && memoryWriteGen() === startGen
      ) {
        deps.memoryRef.current = sqlDoc;
        deps.onMemoryUpdated?.(sqlDoc);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Only the space (tcw) changing should trigger a re-reconcile; the ref
    // and callback are read off `deps` at call time and are stable for a
    // given space.
  }, [deps.tcw, deps.privateAccessRef.current]);

  return runtime;
}

export { DEFAULT_MODEL, DEFAULT_TITLE, readMemoryCache, setThreadModel };
