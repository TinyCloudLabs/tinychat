import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CalendarClockIcon, ChevronDownIcon, ClockIcon } from "lucide-react";
import { feedTaskCommand, type FeedTaskCommand, type FeedTasksView } from "@tinyboilerplate/core";
import { MAIN_BOT } from "@/bots/BotAvatar";
import { PrivateFeedByline } from "./PrivateFeedByline";
import { type NavBot, useBotsNav } from "@/bots/botsNav";
import { Button } from "@/components/ui/button";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";
import { deviceTimeZone } from "./adaptive/engine";
import { cardClass, focusRing } from "./cardKit";
import { FeedTaskComposer } from "./feedTaskComposer";
import { requestFeedTasks, type FeedTasksRequest } from "./feedTasksApi";

type Task = FeedTasksView["tasks"][number];
const prepExample = "Summarize past decisions, outstanding commitments and questions for the next meeting.";
const sources = { feed: "Feed review", meetings: "Meeting prep" };
type BriefDraft = Pick<Task, "id" | "cadence" | "time"> & {
  zone: string | undefined;
  source: keyof typeof sources;
  feedPrompt: string;
  prepPrompt: string;
  query: string;
};
const cadence = { once: "Once", daily: "Every day", weekdays: "Weekdays" };
const quiet = `inline-flex min-h-11 items-center gap-1.5 rounded-lg text-sm font-medium text-muted-foreground hover:text-foreground disabled:opacity-50 ${focusRing}`;
const field = `block min-h-11 w-full min-w-0 rounded-xl border border-border bg-background px-3 py-2 text-base text-foreground ${focusRing}`;
const zoneName = (zone: string) => zone.split("/").at(-1)!.replaceAll("_", " ");
const stamp = (at: number, zone: string) => new Date(at).toLocaleString(undefined, {
  weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone, timeZoneName: "short",
});

// The gateway runs the task. This timer just refreshes a visible Feed close to a scheduled run.
export function nextFeedTaskRefresh(tasks: Task[], now: number): number | undefined {
  const due = tasks.flatMap(task => task.state === "running" ? [now] : task.nextAt ? [task.nextAt] : []);
  if (!due.length) return undefined;
  return Math.min(86_400_000, Math.max(15_000, Math.min(...due) - now + 5_000));
}

interface Props {
  owner: string;
  request?: FeedTasksRequest;
  children: ReactNode;
}

export function FeedTasks(props: Props) {
  return <OwnerTasks key={props.owner} {...props} />;
}

function OwnerTasks({ owner, request = requestFeedTasks, children }: Props) {
  const nav = useBotsNav();
  const main = (nav?.ownerDid?.toLowerCase() === owner.toLowerCase()
    ? nav.bots.find(bot => bot.key === "main" && bot.environment === "private") : undefined)
    ?? { name: MAIN_BOT.name, face: MAIN_BOT };
  const [view, setView] = useState<FeedTasksView | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // Keep the unsent draft in this owner's component while the private view is hidden.
  const [editor, setEditor] = useState<BriefDraft | null>(null);
  useOriginMoveDeferral(!!editor && !!(editor.feedPrompt || editor.query || editor.source === "meetings" || editor.prepPrompt !== prepExample));
  const review = useCallback((draft: string) => {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
    setEditor({
      id, source: "feed", feedPrompt: draft.trim().replace(/\s+/g, " "), prepPrompt: prepExample, query: "",
      cadence: "weekdays", time: "08:00", zone: deviceTimeZone(),
    });
  }, []);
  const [pendingRequest, setPendingRequest] = useState<"read" | "write" | null>(null);
  const busy = pendingRequest === "write";
  const [error, setError] = useState("");
  const active = useRef<{ controller: AbortController; writing: boolean } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const refresh = useCallback(async (change?: FeedTaskCommand) => {
    if (!owner || (active.current && (!change || active.current.writing))) return;
    active.current?.controller.abort();
    const controller = new AbortController();
    active.current = { controller, writing: !!change };
    setPendingRequest(change ? "write" : "read");
    try {
      const updated = await request(owner, controller.signal, change);
      if (controller.signal.aborted) return;
      setView(updated);
      if (!updated) {
        setError(change ? "Couldn’t confirm the change to your scheduled briefs." : "");
        return;
      }
      setConfirmed(true);
      setError("");
      // If the original PUT timed out after it committed, a later GET acknowledges exactly that draft.
      setEditor(current => updated.tasks.some(task => task.id === current?.id) ? null : current);
      if (change?.action === "create") setExpanded(true);
    } catch {
      if (!controller.signal.aborted) setError(change ? "Couldn’t confirm the change. Check your schedule before trying again." : "Couldn’t refresh scheduled briefs.");
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        setPendingRequest(null);
      }
    }
  }, [owner, request]);

  useEffect(() => {
    void refresh();
    return () => { active.current?.controller.abort(); active.current = null; };
  }, [refresh]);
  useEffect(() => {
    if (!view || busy || error) return;
    const delay = nextFeedTaskRefresh(view.tasks, Date.now());
    if (delay === undefined) return;
    const refreshVisible = () => { if (!document.hidden) void refresh(); };
    const timer = setTimeout(refreshVisible, delay);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", refreshVisible); };
  }, [view, refresh, busy, error]);

  // An offline Feed cannot tell that the owner is enrolled. Keep discovery out of the way
  // until the pilot is confirmed. A confirmed schedule still shows a refresh or write failure.
  useEffect(() => {
    if (!error || view) return;
    const retry = () => { void refresh(); };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [error, view, refresh]);

  const tasks = [...(view?.tasks ?? [])].sort((a, b) => (b.result?.at ?? 0) - (a.result?.at ?? 0));
  const canAdd = Boolean(view && tasks.length < 5 && editor === null && !busy && !error);
  const refreshButton = <button type="button" className={quiet} disabled={!!pendingRequest}
    onClick={() => void refresh()}>{pendingRequest ? "Refreshing…" : "Refresh"}</button>;
  return (
    <FeedTaskComposer.Provider value={canAdd ? review : null}>
      {children}
      {!view && confirmed && (
        <p role="alert" className="-mt-4 mb-5 text-sm">
          {error || "Scheduled briefs are unavailable."} Check that you’re signed in and refresh. {refreshButton}
        </p>
      )}
      {view && (
        <section aria-label="Scheduled Feed briefs" className="-mt-4 mb-5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-x-3 px-1">
            {editor || tasks.length === 5 ? (
              <span className="inline-flex min-h-11 items-center gap-1.5 text-sm text-muted-foreground">
                <CalendarClockIcon aria-hidden className="size-4" />
                {editor ? "Private Feed brief" : "5 of 5 briefs"}
              </span>
            ) : (
              <button type="button" className={quiet} disabled={!canAdd} onClick={() => review("")}>
                <CalendarClockIcon aria-hidden className="size-4" />
                Schedule a brief
              </button>
            )}
            {tasks.length > 1 && (
              <button type="button" className={quiet} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded ? "Show latest" : `All ${tasks.length} briefs`}
                <ChevronDownIcon aria-hidden className={`size-4 ${expanded ? "rotate-180" : ""}`} />
              </button>
            )}
          </div>
          {error && <p role="alert" className="text-sm">{error} {refreshButton}</p>}
          {editor !== null && <BriefEditor draft={editor} edit={setEditor} name={main.name} busy={busy} needsRefresh={!!error} save={refresh} />}
          <div className="grid gap-3">
            {(expanded ? tasks : tasks.slice(0, 1)).map(task =>
              <BriefCard key={task.id} main={main} task={task} busy={busy || !!error} save={refresh} />)}
          </div>
        </section>
      )}
    </FeedTaskComposer.Provider>
  );
}

interface Actions {
  busy: boolean;
  save: (change: FeedTaskCommand) => void;
}

const examples = {
  "Decisions": "Which three decisions in my Feed need me first? Tell me why.",
  "Follow-ups": "Flag urgent requests from my agents and suggest what to do next.",
};

function BriefEditor({ draft, edit, name, busy, needsRefresh, save }: Actions & {
  draft: BriefDraft; edit: (draft: BriefDraft | null) => void; name: string; needsRefresh: boolean;
}) {
  const { id, source, query, cadence: repeat, time, zone } = draft;
  const locked = busy || needsRefresh;
  // Keep the copied Main draft and each source's instructions separate. Only the active source is saved.
  const meeting = source === "meetings";
  const promptKey = meeting ? "prepPrompt" : "feedPrompt";
  const prompt = draft[promptKey];
  const topic = query.trim();
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const change = feedTaskCommand.safeParse({
    action: "create", id, prompt, cadence: repeat, time, zone, ...(meeting ? { meetingQuery: topic } : {}),
  });
  return (
    <form className={`${cardClass} mb-3 space-y-4`} aria-label="Schedule a brief"
      onSubmit={event => { event.preventDefault(); if (!locked && change.success) save(change.data); }}>
      <fieldset className="flex flex-wrap gap-x-5 text-base font-medium" disabled={locked}>
        <legend className="sr-only">Brief type</legend>
        {(["feed", "meetings"] as const).map(value => (
          <label key={value} className="flex min-h-11 cursor-pointer items-center gap-2">
            <input type="radio" name="source" value={value} checked={source === value} onChange={() => edit({ ...draft, source: value })} />
            {sources[value]}
          </label>
        ))}
      </fieldset>
      {meeting && <label className="block space-y-2">
        <span className="text-base font-semibold">Meeting topic</span>
        <input type="text" className={field} required minLength={2} maxLength={80} autoComplete="off" disabled={locked}
          value={query} onChange={event => edit({ ...draft, query: event.target.value })} placeholder="e.g. Atlas rollout" />
      </label>}
      <label className="block space-y-2">
        <span className="text-base font-semibold">{meeting ? "What should the brief cover?" : `What should ${name} look for?`}</span>
        <textarea ref={input} rows={2} className={field} required maxLength={240} value={prompt} disabled={locked}
          onChange={event => edit({ ...draft, [promptKey]: event.target.value.replace(/[\r\n\t]/g, " ") })}
          placeholder={meeting ? prepExample : examples.Decisions} />
      </label>
      {!meeting && !prompt && <div className="flex flex-wrap gap-2">
        {Object.entries(examples).map(([label, text]) => <Button key={label} type="button" variant="outline" className="rounded-full"
          disabled={locked} onClick={() => { edit({ ...draft, feedPrompt: text }); input.current?.focus(); }}>{label}</Button>)}
      </div>}
      <div className="grid grid-cols-2 gap-3 text-sm font-medium">
        <label className="min-w-0 space-y-1"><span>Repeat</span>
          <select className={field} value={repeat} disabled={locked} onChange={event => edit({ ...draft, cadence: event.target.value as Task["cadence"] })}>
            {Object.entries(cadence).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="min-w-0 space-y-1"><span>Time</span>
          <input type="time" className={field} required value={time} disabled={locked} onChange={event => edit({ ...draft, time: event.target.value })} />
        </label>
      </div>
      <p className="text-sm text-muted-foreground" title={zone}>
        {!zone ? "Set a time zone on this device to schedule a brief."
          : meeting && time ? `${cadence[repeat]} · ${time} · ${zoneName(zone)}`
          : `${repeat === "once" ? "Next occurrence in " : "Time zone · "}${zoneName(zone)}`}
      </p>
      {meeting ? <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
        {name} searches recent saved meetings{topic && <> for “<bdi>{topic}</bdi>”</>}. Requires Meetings access.
        No calendar, Feed cards or chats. The latest brief appears here.
      </p> : <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
        {name} reviews up to 20 recent Feed card summaries, even when One is closed. The latest brief appears here.
        Requires Feed and chats access. This review skips chats and never sends the brief back to connected agents.
      </p>}
      {zone && time && prompt.trim() && !change.success && (!meeting || query) && <p role="alert" className="text-sm">
        {meeting && topic.length < 2 ? "Enter at least two characters for the meeting topic."
          : meeting ? "Shorten the topic or instructions, or remove special characters." : "Shorten the instructions or remove special characters."}
      </p>}
      <div className="flex items-center justify-end gap-5">
        <button type="button" className={quiet} disabled={busy} onClick={() => edit(null)}>Cancel</button>
        <Button type="submit" className="min-h-11 rounded-full px-5" disabled={locked || !change.success}>
          {busy ? "Saving…" : "Schedule brief"}
        </Button>
      </div>
    </form>
  );
}

function BriefCard({ task, main, busy, save }: Actions & { task: Task; main: Pick<NavBot, "name" | "face"> }) {
  const [confirm, setConfirm] = useState(false);
  const { id, result, state } = task;
  const pause = state === "running" || state === "scheduled" || state === "retrying";
  const status = {
    scheduled: task.nextAt ? `Next · ${stamp(task.nextAt, task.zone)}` : "Scheduled",
    running: task.meetingQuery ? "Reviewing matching meetings…" : "Reviewing your Feed…",
    retrying: task.nextAt ? `Retry · ${stamp(task.nextAt, task.zone)}` : "Will retry automatically",
    paused: "Paused",
    done: "Completed",
    access: task.meetingQuery ? `Paused. Check Meetings access in ${main.name}’s chat settings, then resume here.`
      : `Paused. Open ${main.name}’s chat settings, turn on Feed and chats, then resume here.`,
    failed: "Paused after several attempts. Resume to try at the next scheduled time.",
  }[state];
  return (
    <article className={cardClass} aria-label={task.meetingQuery ? `Meeting prep · ${task.meetingQuery}` : task.prompt}>
      <PrivateFeedByline bot={main} kind="Private brief" working={state === "running"}>
        {result && <time className="sm:ml-auto text-muted-foreground" dateTime={new Date(result.at).toISOString()}>{stamp(result.at, task.zone)}</time>}
      </PrivateFeedByline>
      {task.meetingQuery && <p className="mt-2 text-sm text-muted-foreground">Meeting prep · <bdi>{task.meetingQuery}</bdi></p>}
      <h3 className="mt-2 text-[17px] font-semibold leading-snug">{task.prompt}</h3>
      {result && <BriefText key={result.at} text={result.text} />}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 border-t border-border pt-2 text-sm">
        <p role="status" className="mr-auto flex min-h-11 items-center gap-2 text-muted-foreground">
          <ClockIcon aria-hidden className="size-4 shrink-0" />
          <span>
            <span className="block" title={task.zone}>{cadence[task.cadence]} · {task.time} · {zoneName(task.zone)}</span>
            {status}
          </span>
        </p>
        {confirm ? <>
          <span>Remove this schedule and its brief?</span>
          <button type="button" disabled={busy} className={quiet} onClick={() => setConfirm(false)}>Keep</button>
          <button type="button" disabled={busy} className={`${quiet} text-destructive`} onClick={() => save({ action: "remove", id })}>Remove brief</button>
        </> : <>
          <button type="button" disabled={busy} className={quiet} onClick={() => save({ action: pause ? "pause" : "resume", id })}>
            {pause ? "Pause" : state === "done" ? "Schedule again" : "Resume"}
          </button>
          <button type="button" disabled={busy} className={quiet} onClick={() => setConfirm(true)}>Remove</button>
        </>}
      </div>
    </article>
  );
}

function BriefText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const body = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || open) return;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text, open]);
  return <>
    <p ref={body} className={`mt-2 whitespace-pre-wrap text-base leading-relaxed ${open ? "" : "line-clamp-6"}`}>{text}</p>
    {(open || clipped) && <button type="button" className={quiet} aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "Show less" : "Read full brief"}
    </button>}
  </>;
}
