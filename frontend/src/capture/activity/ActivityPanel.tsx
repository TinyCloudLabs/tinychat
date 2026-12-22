import * as Dialog from "@radix-ui/react-dialog";
import { ActivityIcon, XIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppPlatform } from "@/lib/platform";
import type { UploadState } from "@/lib/audioUpload";
import type { PausedUpload } from "@/capture/upload/pausedUpload";
import { logPipeline } from "@/lib/debugLog";
import type { NotePipelineView } from "@/lib/voiceNotes/useNotePipeline";
import type { LibraryItem } from "../library/LibraryRow";
import { TranscriptionStatus } from "../TranscriptionStatus";
import { activityForFileUpload, activityForNote, type ActivityJob, type ActivityState } from "./activitySelector";
import { useUserTitle } from "../library/rename/RecordingRename";

export interface ActivityNote { item: LibraryItem; jobs: ActivityJob[]; openLabel?: string; actionPending?: boolean; actionError?: string | null }

export function activityNotes(items: readonly LibraryItem[], views: ReadonlyMap<string, NotePipelineView>, platform: AppPlatform): ActivityNote[] {
  return items.map((item) => {
    const view = views.get(item.sourceId);
    return { item, jobs: activityForNote(view, platform), actionPending: view?.actionPending, actionError: view?.actionError };
  }).filter((note) => note.jobs.length > 0);
}

function sameJobs(a: readonly ActivityJob[], b: readonly ActivityJob[]): boolean {
  return a.length === b.length && a.every((job, index) => {
    const next = b[index];
    return next && job.kind === next.kind && job.state === next.state && job.label === next.label &&
      job.destination === next.destination && job.detail === next.detail && job.progress === next.progress &&
      job.diagnostics === next.diagnostics && Boolean(job.retry) === Boolean(next.retry) && job.action?.label === next.action?.label;
  });
}

export const ActivityNoteSection = memo(function ActivityNoteSection(props: ActivityNote & { onOpenNote: (id: string) => void; onClose: () => void; onRendered?: (id: string) => void }) {
  const { item, jobs } = props;
  const heading = useUserTitle(item) ?? item.snippet ?? item.title ?? "Voice note";
  const [copyResult, setCopyResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => { props.onRendered?.(item.sourceId); }, [props.onRendered, item.sourceId, jobs]);
  return <section className="border-b border-border py-4 first:pt-1" aria-label={heading} data-activity-note={item.sourceId}>
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium">{heading}</h3><button type="button" className="min-h-11 text-callout text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { props.onClose(); props.onOpenNote(item.id); }}>{props.openLabel ?? "Open note"}</button></div>
    <fieldset disabled={props.actionPending} className="min-w-0">
    <ul className="space-y-3">{jobs.map((job) => job.kind === "transcribe" ? <li key={job.kind} className="text-callout" data-state={job.state} data-track={job.kind}>
      <TranscriptionStatus job={job} durationSecs={item.durationSecs} testId="activity-transcription-status" />
      {job.diagnostics && <button type="button" className="mt-1 min-h-11 min-w-11 text-callout text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { if (!navigator.clipboard) { setCopyResult("failed"); return; } void navigator.clipboard.writeText(`${item.sourceId} · ${job.kind} · ${job.diagnostics}`).then(() => setCopyResult("copied"), () => setCopyResult("failed")); }}>Copy details</button>}
    </li> : <li key={job.kind} className="text-callout" data-state={job.state} data-track={job.kind}>
      <div className="flex flex-wrap items-center justify-between gap-x-2"><span className="font-medium">{job.label} · {job.destination}</span><span className={job.state === "needs-attention" ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"}>{job.state === "needs-attention" ? "Needs attention" : job.state === "running" ? "In progress" : job.state === "retrying" ? "Retrying" : "Waiting"}</span></div>
      <p className="mt-1 text-muted-foreground">{job.detail}</p>
      {job.progress !== undefined && <progress className="mt-2 h-1 w-full accent-primary" max={1} value={job.progress} aria-label={`${job.label} progress`} />}
      {(job.action || job.retry || job.diagnostics) && <div className="mt-1 flex flex-wrap gap-3">{job.action ? <button type="button" className="min-h-11 min-w-11 text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={job.action.run}>{job.action.label}</button> : job.retry && <button type="button" className="min-h-11 min-w-11 text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={job.retry}>Try again</button>}{job.diagnostics && <button type="button" className="min-h-11 min-w-11 text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { if (!navigator.clipboard) { setCopyResult("failed"); return; } void navigator.clipboard.writeText(`${item.sourceId} · ${job.kind} · ${job.diagnostics}`).then(() => setCopyResult("copied"), () => setCopyResult("failed")); }}>Copy details</button>}</div>}
    </li>)}</ul>
    </fieldset>
    {props.actionPending && <p role="status">Working…</p>}
    {props.actionError && <p role="alert" className="text-callout text-destructive">{props.actionError}</p>}
    {copyResult && <p role={copyResult === "failed" ? "alert" : "status"} className="text-callout text-muted-foreground">{copyResult === "copied" ? "Details copied." : "Couldn't copy details. Try again."}</p>}
  </section>;
}, (before, after) => before.item === after.item && before.onOpenNote === after.onOpenNote && before.onClose === after.onClose
  && before.actionPending === after.actionPending && before.actionError === after.actionError && sameJobs(before.jobs, after.jobs));

export function ActivityPanel(props: { items: readonly LibraryItem[]; views: ReadonlyMap<string, NotePipelineView>; platform: AppPlatform; onOpenNote: (id: string) => void; upload?: UploadState | null; paused?: PausedUpload | null; onOpenUpload?: () => void; onContinueUpload?: () => void; onRetryUpload?: () => void; active?: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const close = useMemo(() => () => setOpen(false), []);
  const notes = useMemo(() => {
    const voice = activityNotes(props.items, props.views, props.platform);
    const file = activityForFileUpload(props.upload ?? null, props.paused ?? null, { open: props.onOpenUpload ?? (() => {}), continue: props.onContinueUpload ?? (() => {}), retry: props.onRetryUpload ?? (() => {}) });
    return file ? [...voice, { item: { id: "__file_upload__", sourceId: "__file_upload__", source: "exo-upload", title: file.title, startedAt: null, durationSecs: null } as LibraryItem, jobs: file.jobs, openLabel: "Open upload" }] : voice;
  }, [props.items, props.views, props.platform, props.upload, props.paused, props.onOpenUpload, props.onContinueUpload, props.onRetryUpload]);
  const previous = useRef(new Map<string, string>());
  useEffect(() => {
    const next = new Map<string, string>();
    for (const note of notes) for (const job of note.jobs) {
      const key = `${note.item.sourceId}:${job.kind}`;
      next.set(key, job.state);
      if (previous.current.get(key) !== job.state) logPipeline("activity_job", note.item.sourceId, job.state, { destination: job.destination, engine: job.kind });
    }
    previous.current = next;
  }, [notes]);
  const running = notes.flatMap((note) => note.jobs).filter((job) => job.state === "running").length;
  const retrying = notes.flatMap((note) => note.jobs).filter((job) => job.state === "retrying").length;
  const waiting = notes.flatMap((note) => note.jobs).filter((job) => job.state === "waiting").length;
  const attention = notes.flatMap((note) => note.jobs).filter((job) => job.state === "needs-attention").length;
  const grouped = (["needs-attention", "running", "retrying", "waiting"] as const).map((state) => ({ state, notes: notes.map((note) => ({ ...note, jobs: note.jobs.filter((job) => job.state === state) })).filter((note) => note.jobs.length > 0) })).filter((group) => group.notes.length > 0);
  const openNote = useCallback((id: string) => id === "__file_upload__" ? props.onOpenUpload?.() : props.onOpenNote(id), [props.onOpenUpload, props.onOpenNote]);
  useEffect(() => { if (notes.length === 0) setOpen(false); }, [notes.length]);
  if (props.active === false || notes.length === 0) return null;
  const content = (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button type="button" className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-lg px-1 text-callout text-foreground hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Activity: ${running} running, ${retrying} retrying, ${waiting} waiting, ${attention} need attention`} data-testid="activity-button">
          <ActivityIcon aria-hidden="true" className="size-4 shrink-0" /> <span className="tnum">{running + retrying + waiting + attention}</span>
          {running > 0 && <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" data-testid="activity-indicator" />}
          {attention > 0 && <span className="tnum rounded-full bg-amber-100 px-1 text-amber-800 dark:bg-amber-950 dark:text-amber-200" aria-hidden="true">{attention}</span>}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[27.5rem] flex-col bg-background pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] shadow-xl focus:outline-none sm:pl-0" data-testid="activity-panel">
          <header className="flex items-center justify-between border-b border-border px-4 py-3">
            <div><Dialog.Title className="text-headline">Activity</Dialog.Title><Dialog.Description className="text-callout text-muted-foreground">{running} running · {retrying} retrying · {waiting} waiting{attention > 0 ? ` · ${attention} need attention` : ""}</Dialog.Description></div>
            <Dialog.Close className="flex size-11 min-w-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="Close Activity"><XIcon aria-hidden="true" className="size-5" /></Dialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {notes.length === 0 ? <p className="py-8 text-callout text-muted-foreground">Nothing in progress. Everything is saved.</p> : grouped.map((group: { state: ActivityState; notes: ActivityNote[] }) => <section key={group.state} aria-label={group.state === "needs-attention" ? "Needs attention" : group.state === "running" ? "In progress" : group.state === "retrying" ? "Retrying" : "Waiting"}><h2 className="text-callout font-semibold text-muted-foreground">{group.state === "needs-attention" ? "Needs attention" : group.state === "running" ? "In progress" : group.state === "retrying" ? "Retrying" : "Waiting"} · {group.notes.reduce((sum, note) => sum + note.jobs.length, 0)}</h2>{group.notes.map((note) => <ActivityNoteSection key={`${group.state}:${note.item.sourceId}`} {...note} onOpenNote={openNote} onClose={close} />)}</section>)}
          </div>
          {(props.platform === "ios" || props.platform === "android") && <p className="border-t border-border px-4 py-3 text-callout text-muted-foreground">Uploads continue while TinyCloud One is open.</p>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
  return content;
}
