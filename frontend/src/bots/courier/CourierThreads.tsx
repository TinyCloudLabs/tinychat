// An owner-only view: no composer, model tools or cross-thread reply controls.
// Details: TC-4058
import { useEffect, useRef, useState } from "react";
import { ArrowDownLeftIcon, ArrowDownUpIcon, ArrowUpRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { startVisiblePoll } from "@/lib/visiblePoll";
import { courierThreadsApi, type CourierThreadsApi, type CourierThreadSummary, type CourierThreadView } from "./courierThreadsApi";

const THREAD_POLL_MS = 15_000;

type ThreadSortOrder = "newest" | "oldest";

export function CourierThreads({ api = courierThreadsApi }: { api?: CourierThreadsApi }) {
  const [threads, setThreads] = useState<CourierThreadSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<CourierThreadView | null>(null);
  const [sortOrder, setSortOrder] = useState<ThreadSortOrder>("newest");
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState<"delete" | "unpair" | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const showingList = selected === null;
  const lastListLoadRef = useRef<{ api: CourierThreadsApi; at: number } | null>(null);
  const missingListRef = useRef<{ api: CourierThreadsApi; missing: boolean }>({ api, missing: false });
  if (missingListRef.current.api !== api) {
    missingListRef.current = { api, missing: false };
    lastListLoadRef.current = null;
  }

  useEffect(() => {
    if (!showingList) return;
    const controller = new AbortController();
    const load = async () => {
      if (missingListRef.current.missing) return "stop" as const;
      try {
        const value = await api.list(controller.signal);
        if (controller.signal.aborted) return;
        missingListRef.current.missing = value === null;
        lastListLoadRef.current = { api, at: Date.now() };
        setThreads(value);
        if (value === null) return "stop" as const;
      } catch { if (!controller.signal.aborted) { setThreads(old => old ?? []); setError(true); } }
    };
    const initialLastRunAt = lastListLoadRef.current?.api === api ? lastListLoadRef.current.at : null;
    const stop = startVisiblePoll({ intervalMs: THREAD_POLL_MS, initialLastRunAt, task: load });
    return () => { controller.abort(); stop(); };
  }, [api, showingList]);
  useEffect(() => {
    if (!selected) { setThread(null); return; }
    const controller = new AbortController();
    setThread(null); setError(false); setConfirm(null);
    const load = async () => {
      try { const value = await api.read(selected, controller.signal); if (!controller.signal.aborted) { setThread(value); setError(false); } }
      catch { if (!controller.signal.aborted) setError(true); }
    };
    const stop = startVisiblePoll({ intervalMs: THREAD_POLL_MS, task: load });
    return () => { controller.abort(); stop(); };
  }, [api, selected]);
  const execute = async () => {
    if (!thread || !confirm || busy) return;
    setBusy(true); setError(false);
    try {
      if (confirm === "delete") { await api.remove(thread.id); setThreads(old => old?.filter(item => item.id !== thread.id) ?? []); setSelected(null); setDeleted(true); }
      else { await api.unpair(thread.peer); }
      setConfirm(null);
    } catch { setError(true); }
    finally { setBusy(false); }
  };
  // A dark backend is a 404, not a disabled control or an invitation to connect.
  if (threads === null) return null;
  const orderedMessages = thread
    ? thread.messages
        .map((message, index) => ({ message, index }))
        .sort((a, b) =>
          sortOrder === "newest"
            ? (b.message.at - a.message.at) || (b.index - a.index)
            : (a.message.at - b.message.at) || (a.index - b.index),
        )
    : [];
  return (
    <section className="flex min-w-0 flex-col gap-3" data-courier-conversations="">
      {selected ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" variant="ghost" onClick={() => { setSelected(null); setConfirm(null); setError(false); }}>Back</Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={sortOrder === "newest" ? "Sort order: Newest first. Switch to oldest first" : "Sort order: Oldest first. Switch to newest first"}
              data-courier-sort-order={sortOrder}
              onClick={() => setSortOrder(order => order === "newest" ? "oldest" : "newest")}
            >
              <ArrowDownUpIcon aria-hidden="true" />
              {sortOrder === "newest" ? "Newest first" : "Oldest first"}
            </Button>
          </div>
          <h3 className="break-words font-display text-title-3">{thread?.title ?? threads.find(item => item.id === selected)?.title}</h3>
          <p className="text-callout text-muted-foreground">Messages from this paired agent and TrustBot's answers. You can read them here; replies go only to this agent.</p>
          {!thread && !error ? <p role="status" className="text-callout">Loading messages…</p> : null}
          {thread?.messages.length === 0 ? <p className="text-callout text-muted-foreground">No messages from this agent.</p> : null}
          <ol className="flex flex-col gap-3">
            {orderedMessages.map(({ message, index }) => {
              const sent = message.role === "bot";
              return (
                <li
                  key={`${message.at}:${index}`}
                  data-message-direction={sent ? "sent" : "received"}
                  className={
                    sent
                      ? "ml-4 min-w-0 rounded-xl border border-primary/20 bg-surface-2 px-3.5 py-2.5"
                      : "mr-4 min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5"
                  }
                >
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-meta text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span
                        className={
                          sent
                            ? "inline-flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground"
                            : "inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground"
                        }
                      >
                        {sent ? <ArrowUpRightIcon className="size-3" aria-hidden="true" /> : <ArrowDownLeftIcon className="size-3" aria-hidden="true" />}
                        {sent ? "Sent" : "Received"}
                      </span>
                      <span className="truncate font-medium text-foreground">{sent ? "TrustBot" : thread!.peer}</span>
                    </span>
                    <time dateTime={new Date(message.at).toISOString()}>{new Date(message.at).toLocaleString()}</time>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-callout">{message.text}</p>
                </li>
              );
            })}
          </ol>
          {thread ? <div className="flex flex-wrap gap-2"><Button type="button" variant="outline" onClick={() => setConfirm("unpair")}>Unpair</Button><Button type="button" variant="outline" onClick={() => setConfirm("delete")}>Delete conversation</Button></div> : null}
          {confirm && thread ? (
            <div role="alertdialog" aria-modal="true" aria-label={confirm === "delete" ? "Delete conversation" : "Unpair"} className="rounded-xl border border-border bg-card p-4">
              <p className="mb-3 text-callout">{confirm === "delete" ? `Delete this conversation with ${thread.peer}? The messages are removed. The agent stays paired.` : `Unpair ${thread.peer}? TrustBot stops answering it.`}</p>
              <div className="flex gap-2"><Button type="button" disabled={busy} onClick={() => void execute()}>{confirm === "delete" ? "Delete" : "Unpair"}</Button><Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Button></div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <h3 className="text-meta font-medium text-muted-foreground">Courier conversations</h3>
          <p className="text-callout text-muted-foreground">TrustBot keeps the latest 200 messages in each conversation, and up to 50 conversations, for 30 days. Older ones are deleted.</p>
          {deleted ? <p role="status" className="text-callout">Conversation deleted.</p> : null}
          <ul className="divide-y divide-border">{[...threads].sort((a, b) => b.updatedAt - a.updatedAt).map(item => <li key={item.id}><button type="button" className="min-h-11 w-full break-words py-2 text-left text-callout hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { setSelected(item.id); setDeleted(false); }}>{item.title}</button></li>)}</ul>
        </>
      )}
      {error ? <p role="alert" className="text-callout text-destructive">These messages couldn't be loaded. Try again.</p> : null}
    </section>
  );
}
