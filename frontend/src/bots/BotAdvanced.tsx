import { useEffect, useState } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { FeedTasksView } from "@tinyboilerplate/core";
import { adaptiveFeedEnabled } from "@/feed/adaptive/flag";
import { feedPolicyDatabase, readFeedPolicy } from "@/feed/adaptive/store";
import { requestFeedTasks } from "@/feed/feedTasksApi";
import type { BotPanelProps } from "./BotPanel";

type Assignment = Omit<FeedTasksView["tasks"][number], "result">;
const cadence = { once: "Once", daily: "Every day", weekdays: "Weekdays" };
const stateLabel = {
  scheduled: "Scheduled", running: "Running", retrying: "Retrying", paused: "Paused",
  done: "Completed", access: "Paused · Needs Feed and chats access", failed: "Paused · Run failed",
};
const accessLabel = { on: "Allowed", off: "Off", ended: "Expired" };

function ScheduledBriefs({ owner }: { owner: string }) {
  const [tasks, setTasks] = useState<Assignment[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void requestFeedTasks(owner, signal).then(view => {
      // The inspector shows assignments only. Leave the contents of the resulting briefs in Feed.
      if (!signal.aborted) setTasks(view?.tasks.map(({ id, prompt, meetingQuery, cadence, time, zone, state, nextAt }) =>
        ({ id, prompt, meetingQuery, cadence, time, zone, state, nextAt })) ?? null);
    }, () => { if (!signal.aborted) setTasks(null); });
    return () => controller.abort();
  }, [owner]);

  return (
    <section className="space-y-1.5">
      <h4 className="font-medium text-foreground">Scheduled briefs</h4>
      {tasks === undefined ? <p role="status">Checking schedules…</p> : tasks === null ? (
        <p>Schedules unavailable. Reopen Advanced to check again.</p>
      ) : (
        <>
          {tasks.length ? (
            <ul className="space-y-2">
              {tasks.map(task => (
                <li key={task.id} className="rounded-xl bg-background/80 p-2.5">
                  {task.meetingQuery && <p>Meeting prep · <bdi>{task.meetingQuery}</bdi></p>}
                  <p className="text-foreground" dir="auto">{task.prompt}</p>
                  <p className="mt-1">{cadence[task.cadence]} · {task.time} · {task.zone}</p>
                  <p>{task.meetingQuery && task.state === "access" ? "Paused · Needs Meetings access" : stateLabel[task.state]}</p>
                  {task.nextAt !== null ? (
                    <p>{task.state === "retrying" ? "Retry" : "Next"} · <time dateTime={new Date(task.nextAt).toISOString()}>
                      {new Date(task.nextAt).toLocaleString(undefined, {
                        month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: task.zone, timeZoneName: "short",
                      })}
                    </time></p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : <p>No briefs scheduled. In Feed, choose “Schedule a brief”.</p>}
          <p>Briefs run even with Chat closed. Manage these schedules in Feed. There’s no personal crontab.</p>
        </>
      )}
    </section>
  );
}

// Read only the owner's saved policy. The normal Feed hook also syncs to connected agents.
async function savedInstructions(tcw: TinyCloudWeb, signal: AbortSignal) {
  const db = feedPolicyDatabase(tcw);
  const policy = await readFeedPolicy({
    ...db,
    query: (sql, params, options) => db.query(sql, params, { ...options, signal }),
  });
  return policy?.promptText ?? "";
}

function FeedTuning({ tcw }: { tcw: TinyCloudWeb }) {
  const [prompt, setPrompt] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void savedInstructions(tcw, signal).then(text => {
      if (!signal.aborted) setPrompt(text);
    }, () => { if (!signal.aborted) setPrompt(null); });
    return () => controller.abort();
  }, [tcw]);

  return (
    <section className="space-y-1.5">
      <h4 className="font-medium text-foreground">Feed instructions</h4>
      {prompt === undefined ? <p role="status">Loading instructions…</p> : prompt === null ? (
        <p>Couldn’t load your saved instructions.</p>
      ) : prompt.trim() ? (
        <>
          <p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-xl bg-background/80 p-2.5 text-foreground" dir="auto">{prompt}</p>
          <p>These tune your Feed only. Connected Feed agents can read them. Your assistant’s personality stays the same.</p>
        </>
      ) : <p>No instructions saved. Use Tune feed to set your priorities.</p>}
    </section>
  );
}

export default function BotAdvanced({ bot, tcw, feedAccess }: Pick<BotPanelProps, "bot" | "tcw" | "feedAccess">) {
  const primary = bot.key === "main";
  return (
    <div className="space-y-4 px-3 pb-3 text-callout leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
      <section className="space-y-1.5">
        <h4 className="font-medium text-foreground">
          {primary ? "Primary" : "Additional"} assistant · <code>{primary ? "main.md" : "sibling.md"}</code>
        </h4>
        <p>TinyCloud manages this role. There’s no editable <code>SOUL.md</code>.</p>
        {primary && bot.private ? (
          <p><span className="font-medium text-foreground">Feed and chats · {feedAccess ? accessLabel[feedAccess] : "Unknown"}</span><br />
            Only your primary assistant can use this permission to read your Feed in Chat.</p>
        ) : (
          <p>{primary ? "You direct this assistant in Chat." : "This assistant doesn’t inherit meeting, file, Telegram or Feed reads from your primary assistant. Check Posting rules in your Feed for private cards."}</p>
        )}
        <p>Outside agents can send cards through their own Feed connections, each with its own permissions.</p>
      </section>
      {bot.private && !primary && (
        <section className="space-y-1.5">
          <h4 className="font-medium text-foreground">Chat history</h4>
          <p>{bot.archiveHistory
            ? "Saving to your TinyCloud space was selected at setup. New messages need an active history permission to sync."
            : "Saving to your TinyCloud space wasn’t selected at setup."}</p>
          <p>This bot can resume recent work after it sleeps. Its workspace can expire or be lost if the server is replaced. Saving chat history keeps a copy of the conversation, separate from the bot’s working files.</p>
        </section>
      )}
      {primary && bot.private && tcw?.did ? (
        <>
          <ScheduledBriefs owner={tcw.did} />
          {adaptiveFeedEnabled() && tcw.spaceId ? <FeedTuning tcw={tcw} /> : null}
        </>
      ) : null}
    </div>
  );
}
