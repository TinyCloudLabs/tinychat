import { useId, useRef, useState } from "react";
import { ResponsiveSheet, ResponsiveSheetBody } from "@/components/ui/responsive-sheet";
import { useSizeClass } from "@/lib/sizeClass";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";
import { COMMENT_MAX_LENGTH } from "./CardConversation";
import { fieldClass, pillClass, primaryPillClass } from "./cardKit";

export type OpenKeySaved = (declined: boolean, code: string, expired: boolean) => void;
export type PrepareOpenKeyDone = (draft: string, send: OpenKeyDoneData["send"]) => OpenKeySaved;
export interface OpenKeyDoneData {
  title: string; from: string; via?: string; permissions?: string; declined: boolean; code: string;
  draft: string; send: (text: string) => Promise<boolean | string>;
}

export function NextDecisionSwitch({ on, toggle }: { on: boolean; toggle: () => void }) {
  return <button type="button" role="switch" aria-checked={on} onClick={toggle}
    className="inline-flex min-h-8 items-center gap-2 rounded-full px-1 font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <span aria-hidden className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${on ? "bg-foreground" : "bg-muted-foreground/30"}`}>
      <span className={`size-3 rounded-full bg-background transition-transform ${on ? "translate-x-3" : "translate-x-0"}`} />
    </span>
    <span>Next decision</span>
  </button>;
}

export function OpenKeyDone({ data, blocked, next, close }: {
  data: OpenKeyDoneData; blocked: boolean; next?: { on: boolean; toggle: () => void }; close: (advance: boolean) => void;
}) {
  const [text, setText] = useState(data.draft);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [notice, setNotice] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const counterId = useId();
  const draft = text.trim();
  const overBy = draft ? text.length - COMMENT_MAX_LENGTH : 0;
  const blockedDraft = blocked && !!draft;
  const cannotSend = blockedDraft || overBy > 0;
  const { size } = useSizeClass();
  useOriginMoveDeferral(!!draft || busy);
  async function finish() {
    if (sending.current || cannotSend) return;
    if (!draft) { close(true); return; }
    sending.current = true; setBusy(true); setFailed(false);
    try {
      const result = await data.send(draft);
      if (typeof result === "string") { setNotice(result); setText(""); }
      else if (result) close(true);
      else setFailed(true);
    } finally { sending.current = false; setBusy(false); }
  }
  return <ResponsiveSheet open title={data.title} description={data.declined ? "Approval declined" : "Approved in OpenKey"} dismissible={!busy} draggable={false}
    onOpenAutoFocus={(event) => {
      event.preventDefault();
      (size === "compact" ? event.target as HTMLElement : input.current)?.focus({ preventScroll: true });
    }}
    contentProps={{ "data-openkey-done": "" }} onOpenChange={(open) => { if (!open && !sending.current) { if (draft) setDiscard(true); else close(false); } }}
    footer={<>
      <span role="status" className="sr-only">{discard ? "Discard your unsent comment?" : ""}</span>
      {discard ? <div className="flex w-full flex-wrap items-center justify-end gap-2 text-sm">
        <p aria-hidden className="mr-auto w-full sm:w-auto">Discard your unsent comment?</p>
        <button type="button" className={`${pillClass} whitespace-nowrap`} onClick={() => { setDiscard(false); input.current?.focus(); }}>Keep editing</button>
        <button type="button" className={pillClass} onClick={() => close(false)}>Discard</button>
      </div> : <>
        {next && !cannotSend && !busy && <div className="mr-auto text-xs"><NextDecisionSwitch {...next} /></div>}
        <button type="button" className={primaryPillClass} disabled={busy || cannotSend} onClick={() => void finish()}>{busy ? "Sending…" : "OK"}</button>
      </>}
    </>}>
    <ResponsiveSheetBody className="space-y-2 text-sm">
      <p>Requested by {data.from}{data.via && <> · Verified source: {data.via}</>}</p>
      {data.permissions && <p>Permissions: {data.permissions}</p>}
      {data.code && <p className="max-h-20 overflow-auto break-all">Approval code: <code>{data.code}</code></p>}
      <p>Answer saved.</p>
      {notice ? <p role="status">{notice}</p> : <>
        <label className="block">Comment<textarea ref={input} className={fieldClass} value={text} readOnly={busy}
          aria-invalid={overBy > 0} aria-describedby={overBy > 0 ? counterId : undefined}
          onInput={(event) => { setText(event.currentTarget.value); setFailed(false); setDiscard(false); }} /></label>
        <p id={counterId} role={draft && overBy >= -200 ? "status" : undefined} className={`text-right text-xs tabular-nums ${overBy > 0 ? "font-medium text-destructive" : "text-muted-foreground"}`}>
          {text.length.toLocaleString("en-US")} / 2,500{overBy > 0 && ` · ${overBy.toLocaleString("en-US")} over`}
        </p>
        {blockedDraft && !busy ? <p role="status">This card closed or changed. You can copy your comment, or clear the box to continue.</p>
          : failed && <p role="alert" className="text-destructive">Your comment wasn’t sent. Try again.</p>}
      </>}
    </ResponsiveSheetBody>
  </ResponsiveSheet>;
}
