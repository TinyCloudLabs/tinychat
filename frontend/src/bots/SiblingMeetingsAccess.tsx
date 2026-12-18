import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { siblingMeetingAccess, type MeetingChoice, type MeetingRefusal } from "./siblingMeetingAccess";

type State = { status: "loading" | "saving" | "missing" | "failed" | "unconfirmed" | MeetingRefusal }
  | { status: "ready" | "changed"; choice: MeetingChoice };

function describe(state: State, primary: string) {
  switch (state.status) {
    case "loading": return "Checking access…";
    case "saving": return "Saving…";
    case "missing": return "Meetings access is unavailable for this bot.";
    case "failed": return "Couldn’t load Meetings access.";
    case "unconfirmed": return "Couldn’t confirm the change. Check the current setting before trying again.";
    case "meetings_off": return `Still off. Turn on Meetings in ${primary}’s Agent access first.`;
    case "meetings_ended": return `Still off. Renew Meetings in ${primary}’s Agent access first.`;
    case "meetings_unavailable": return "Still off. We couldn’t verify your Meetings permission.";
  }
  const { choice } = state;
  if (!choice.allowed) return "Off for this bot.";
  if (choice.effective === "on") return "Allowed for this bot. Ask about a meeting in your next message.";
  if (choice.effective === "unavailable") return "Choice saved. We couldn’t confirm access for this bot.";
  return `Allowed here, but access is paused. ${primary}’s Meetings permission ${choice.effective === "ended" ? "has ended" : "is off"}.`;
}

/** Mounted in the selected private bot’s panel, keyed by owner, space and bot. */
export function SiblingMeetingsAccess({ owner, botKey, name, primary }: {
  owner: string; botKey: string; name: string; primary: string;
}) {
  const [state, setState] = useState<State>({ status: "loading" });
  const pending = useRef<AbortController | null>(null);
  const update = useCallback(async (current?: MeetingChoice) => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setState({ status: current ? "saving" : "loading" });
    try {
      const result = await siblingMeetingAccess(owner, botKey, request.signal,
        current ? { allowed: !current.allowed, expectedRevision: current.revision } : undefined);
      // Another device changed this bot. Show its choice without replaying the owner's click.
      const latest = result === "conflict" ? await siblingMeetingAccess(owner, botKey, request.signal) : result;
      if (request.signal.aborted) return;
      if (latest === "conflict") throw new Error("unexpected_conflict");
      setState(typeof latest === "string" ? { status: latest } : {
        status: result === "conflict" ? "changed" : "ready", choice: latest,
      });
    } catch {
      if (!request.signal.aborted) setState({ status: current ? "unconfirmed" : "failed" });
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, [owner, botKey]);

  useEffect(() => {
    void update();
    return () => { pending.current?.abort(); pending.current = null; };
  }, [update]);

  const choice = "choice" in state ? state.choice : null;
  const busy = state.status === "loading" || state.status === "saving";
  const failed = state.status === "failed" || state.status === "unconfirmed";
  return (
    <section aria-label="Agent access" data-bot-meetings="" className="flex flex-col gap-3 text-callout [overflow-wrap:anywhere]">
      <h2 className="text-headline font-medium">Agent access</h2>
      <h3 className="font-medium">Meetings</h3>
      {state.status !== "missing" && <>
        <p>If allowed, <bdi>{name}</bdi> can read saved meeting details, notes and transcripts during chats. What it reads goes to the model that answers you. No background monitoring.</p>
        <p className="text-muted-foreground">This app setting uses the same Meetings permission as <bdi>{primary}</bdi>. Access resumes if you renew that permission. Turning this setting off blocks new reads for this bot. Earlier meeting details can stay in this chat. After a read, this chat can’t exchange messages with other bots.</p>
      </>}
      <p role={failed ? "alert" : "status"} className="text-muted-foreground">
        {state.status === "changed" && "The setting changed elsewhere. Review the current choice. "}
        {describe(state, primary)}
      </p>
      {!busy && state.status !== "missing" && <div className="flex flex-wrap gap-2">
        {choice && <Button size="sm" variant="outline" type="button" onClick={() => void update(choice)}>
          {choice.allowed ? "Turn off meetings" : "Allow meetings"}
        </Button>}
        {(!choice || (choice.allowed && choice.effective !== "on")) && (
          <Button size="sm" variant="outline" type="button" onClick={() => void update()}>Check again</Button>
        )}
      </div>}
    </section>
  );
}
