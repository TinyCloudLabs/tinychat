import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { createPortal } from "react-dom";
import { ExternalLinkIcon, KeyRoundIcon, XIcon } from "lucide-react";
import { isTauriDesktop, openExternalInTauri } from "./inAppLink";
import {
  buildOpenKeyApprovalEmbedUrl,
  OPENKEY_ORIGIN,
  parseOpenKeyApprovalMessage,
} from "./openKeyApprovalEmbed";
import {
  initialOpenKeyModalState,
  transitionOpenKeyModal,
  type OpenKeyModalEvent,
  type OpenKeyModalPhase,
} from "./openKeyApprovalMachine";

const DEFAULT_FRAME_HEIGHT = 480;
const MIN_FRAME_HEIGHT = 320;
const MAX_VIEWPORT_FRACTION = 0.85;
const READY_TIMEOUT_MS = 10_000;

function clampFrameHeight(rawHeight: number): number {
  const maxHeight = typeof window === "undefined"
    ? 720
    : Math.max(MIN_FRAME_HEIGHT, Math.floor(window.innerHeight * MAX_VIEWPORT_FRACTION));
  return Math.min(Math.max(Math.ceil(rawHeight), MIN_FRAME_HEIGHT), maxHeight);
}

export interface OpenKeyApprovalModalProps {
  url: string;
  requestId: string;
  openkeyOrigin?: string;
  opener?: HTMLElement;
  onApproved: (code?: string) => void;
  onDeclined: () => void;
  onClose: () => void;
  onOpenExternal?: () => void;
}

export function OpenKeyApprovalModal({
  url,
  requestId,
  openkeyOrigin = OPENKEY_ORIGIN,
  opener,
  onApproved,
  onDeclined,
  onClose,
  onOpenExternal,
}: OpenKeyApprovalModalProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const onApprovedRef = useRef(onApproved);
  const onDeclinedRef = useRef(onDeclined);
  const onCloseRef = useRef(onClose);
  onApprovedRef.current = onApproved;
  onDeclinedRef.current = onDeclined;
  onCloseRef.current = onClose;

  const [modalState, dispatch] = useReducer(
    transitionOpenKeyModal,
    requestId,
    (id) => initialOpenKeyModalState(id, DEFAULT_FRAME_HEIGHT),
  );
  const stateRef = useRef<OpenKeyModalPhase>(modalState);
  const send = useCallback((event: OpenKeyModalEvent): OpenKeyModalPhase => {
    const next = transitionOpenKeyModal(stateRef.current, event);
    stateRef.current = next;
    dispatch(event);
    return next;
  }, []);
  const handleClose = useCallback(() => {
    send({ type: "close" });
    onCloseRef.current();
  }, [send]);

  const ready = modalState.phase === "ready" || modalState.phase === "settled";
  const slow = modalState.phase === "slow";
  const frameHeight = modalState.frameHeight;

  const parentOrigin = typeof window === "undefined" ? "" : window.location.origin;
  const host = useMemo(() => {
    try {
      return new URL(openkeyOrigin).host;
    } catch {
      return "openkey.so";
    }
  }, [openkeyOrigin]);
  const embedUrl = useMemo(
    () => buildOpenKeyApprovalEmbedUrl(url, parentOrigin, requestId),
    [url, parentOrigin, requestId],
  );

  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [opener]);

  useEffect(() => {
    if (stateRef.current.requestId !== requestId) {
      send({ type: "reset", requestId, defaultHeight: DEFAULT_FRAME_HEIGHT });
    }
  }, [requestId, send]);

  useEffect(() => {
    if (modalState.phase !== "connecting") return;
    const timer = window.setTimeout(() => send({ type: "ready_timeout" }), READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [modalState.phase, send]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleClose]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== openkeyOrigin) return;
      if (!iframeRef.current?.contentWindow || event.source !== iframeRef.current.contentWindow) return;
      const msg = parseOpenKeyApprovalMessage(event.data, requestId);
      if (!msg) return;

      switch (msg.type) {
        case "openkey:approval:ready":
          send({ type: "ready" });
          break;
        case "openkey:approval:resize":
          send({ type: "resize", height: clampFrameHeight(msg.height) });
          break;
        case "openkey:approval:close":
          handleClose();
          break;
        case "openkey:approval:result": {
          const wasSettled = stateRef.current.phase === "settled";
          const next = send({
            type: "result",
            outcome: msg.outcome,
            ...(msg.outcome === "approved" ? { code: msg.code ?? msg.shortCode ?? msg.fullCode } : {}),
          });
          if (!wasSettled && next.phase === "settled") {
            if (next.outcome === "approved") {
              onApprovedRef.current(next.code);
            } else {
              onDeclinedRef.current();
            }
          }
          break;
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [openkeyOrigin, requestId, send, handleClose]);

  if (typeof document === "undefined") return null;

  const handleOpenExternal = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (isTauriDesktop()) {
      event.preventDefault();
      void openExternalInTauri(url)?.then((opened) => { if (opened) onOpenExternal?.(); });
      return;
    }
    onOpenExternal?.();
  };

  return createPortal(
    <div
      data-openkey-approval-backdrop=""
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="OpenKey approval"
        data-openkey-approval-modal=""
        className="flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-[#fafafa] text-foreground shadow-2xl dark:bg-zinc-950 sm:w-[440px] sm:max-w-[calc(100vw-2rem)] sm:rounded-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.08] bg-white px-4 py-2.5 dark:border-white/[0.1] dark:bg-zinc-900">
          <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">OpenKey · {host}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleOpenExternal}
              className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
            >
              <span>Open in new tab</span>
              <ExternalLinkIcon aria-hidden className="size-3.5" />
            </a>
            <button
              ref={closeButtonRef}
              type="button"
              aria-label="Close OpenKey approval"
              onClick={handleClose}
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.08]"
            >
              <XIcon aria-hidden className="size-4" />
            </button>
          </div>
        </div>
        <div className="relative min-h-0 flex-1 overflow-y-auto bg-white dark:bg-zinc-950">
          {!ready && (
            <div
              role="status"
              className="flex flex-col items-center gap-2 px-6 py-4 text-center text-sm text-muted-foreground"
            >
              <p>Connecting to OpenKey…</p>
              {slow && (
                <p className="text-xs">
                  Taking longer than expected?{" "}
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={handleOpenExternal}
                    className="font-medium text-foreground underline underline-offset-2"
                  >
                    Open in new tab
                  </a>
                  .
                </p>
              )}
            </div>
          )}
          <iframe
            ref={iframeRef}
            src={embedUrl}
            title="OpenKey approval"
            allow="clipboard-write *; publickey-credentials-get *; publickey-credentials-create *"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            style={{ height: `${frameHeight}px` }}
            className="block w-full border-0 transition-[height] duration-150 ease-out"
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}
