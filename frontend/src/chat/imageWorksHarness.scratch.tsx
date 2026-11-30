// SCRATCH, NOT FOR COMMIT (TC-3144 "Works" check). modelRouterRuntimeHarness.tsx with a router around it: the real
// useChatRuntime and the real Thread, mounted in a browser against a local server.
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import "../index.css";
import { offeredChatModelContextTokens } from "@tinyboilerplate/core";
import { useChatRuntime } from "./runtime";
import { Thread } from "./Thread";
import type { SelectionView, ModelSelectionController } from "./modelSelection";
import { createMeetingMessageRegistry } from "./pendingHandoff";
import { DEFAULT_CONTEXT_TOKENS } from "./compaction";
import { promotedCanvasForTurn } from "../lib/conversationCanvasStore";
import { createRuntimeShim } from "../harness/runtimeShim";

declare global {
  interface Window {
    worksHarness?: { send: (text: string) => void; events: string[] };
  }
}

const { events, tcw, sessionStore } = createRuntimeShim({ scenario: "healthy", canvas: false });

const EMPTY_VIEW: SelectionView = { threadId: null, phase: "choosing", model: null, revision: 0, saving: false, saveFailed: false, canSend: false, canPick: false };

function Harness() {
  const [view, setView] = useState(EMPTY_VIEW);
  const controllerRef = useRef<ModelSelectionController | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  const agentEnabledRef = useRef(false);
  const privateAccessRef = useRef({ active: true, revision: "fixture", generation: 0 });
  const memoryRef = useRef<string | null>(null);
  const registry = useMemo(() => createMeetingMessageRegistry(), []);
  const runtime = useChatRuntime(
    useMemo(
      () => ({
        tcw,
        sessionStore,
        backendUrl: location.origin,
        selectionControllerRef: controllerRef,
        onSelectionView: (next: SelectionView) => {
          events.push(`view:${next.threadId}:${next.phase}:${next.model ?? "none"}:${next.message ?? ""}`);
          setView(next);
        },
        onSelectionAuthFailure: () => events.push("auth-failure"),
        memoryRef,
        activeThreadIdRef,
        agentEnabledRef,
        privateAccessRef,
        meetingMessageRegistry: registry,
        getPromotedCanvas: (threadId: string) => promotedCanvasForTurn(tcw, threadId),
        getCheckpoint: async () => null,
        appendCompaction: async () => {
          throw new Error("unexpected compaction");
        },
        summarize: async () => {
          throw new Error("unexpected summary");
        },
        contextTokensFor: (model: string) => offeredChatModelContextTokens(model) ?? DEFAULT_CONTEXT_TOKENS,
      }),
      [registry],
    ),
  );

  useEffect(() => {
    window.worksHarness = {
      send: (text) => runtime.thread.append({ role: "user", content: [{ type: "text", text }], startRun: true }),
      events,
    };
  }, [runtime]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread tcw={tcw} selection={view} onRetrySelection={() => controllerRef.current?.retry()} onReload={() => {}} />
      <div id="sendable">{String(view.canSend)}</div>
    </AssistantRuntimeProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <MemoryRouter>
    <Harness />
  </MemoryRouter>,
);
