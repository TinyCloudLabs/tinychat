// Main's read settings (each off by default), shown in Main's chat sheet next to Web access: Meetings, and Feed and
// chats. Turning one on signs one read delegation covering every area that will then be on; the service keeps it for
// 7 days at most.
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ASK_STRINGS } from "./askStrings";
import { BotsRouteMissing } from "./botsApi";
import { FEED_CHATS_ACCESS_STRINGS, MEETINGS_ACCESS_STRINGS, READ_REVOKE_PENDING, TELEGRAM_ACCESS_STRINGS } from "./botsStrings";
import { ChatReadAccess } from "./ChatReadAccess";
import type { ReadArea } from "./trustbotReadAreas";
import { changeReadArea, type ReadAreaApi, type ReadSettings } from "./trustbotReadGrant";

export type MeetingsAccessApi = ReadAreaApi;

type AccessCopy = Record<Exclude<keyof typeof MEETINGS_ACCESS_STRINGS, "on">, string> & { on(date: string): string };
const dateOf = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });

function Confirm({ copy: COPY, onConfirm, onCancel, busy }: { copy: AccessCopy; onConfirm: () => void; onCancel: () => void; busy: boolean }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  return (
    <div
      ref={box}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      className="flex flex-col gap-3 rounded-xl border border-border bg-muted p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <p id={`${id}-title`} className="text-headline">{COPY.confirmTitle}</p>
      <p id={`${id}-body`} className="text-callout text-muted-foreground">{COPY.confirmBody}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={onConfirm}>{COPY.confirm}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{COPY.cancel}</Button>
      </div>
    </div>
  );
}

/**
 * `onChanged` hears of a change the owner made here, with the stored settings. In a card in the conversation the section
 * offers `onNotNow` beside its button and leaves out the list of chats (`chatList={false}`).
 */
interface AccessProps {
  api: MeetingsAccessApi;
  onSettings?: (settings: ReadSettings) => void;
  onChanged?: (settings: ReadSettings) => void;
  onNotNow?: () => void;
  chatList?: boolean;
}

export function MeetingsAccess(props: AccessProps) {
  return <ReadAreaAccess {...props} area="meetings" copy={MEETINGS_ACCESS_STRINGS} />;
}

export function FeedChatsAccess(props: AccessProps) {
  return <ReadAreaAccess {...props} area="feed_chats" copy={FEED_CHATS_ACCESS_STRINGS} />;
}

export function TelegramAccess(props: Omit<AccessProps, "onSettings">) {
  return <ReadAreaAccess {...props} area="telegram" copy={TELEGRAM_ACCESS_STRINGS} />;
}

/** Renders nothing while loading and when the service answers 404 (the feature is not on for this account). */
function ReadAreaAccess({ api, area: AREA, copy: COPY, onSettings, onChanged, onNotNow, chatList = true }: AccessProps & {
  area: ReadArea; copy: AccessCopy;
}) {
  const id = useId();
  const [saved, setSaved] = useState<ReadSettings | null>(null);
  const [loadedApi, setLoadedApi] = useState<MeetingsAccessApi | null>(null);
  const [missing, setMissing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  // Set after an Off the node did not confirm: when the grant ends by itself, in ms (null when not known), and whether it is kept for a retry.
  const [revokePending, setRevokePending] = useState<{ endsAt: number | null; retrying: boolean } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    api.readSettings().then(
      (settings) => { if (current) { setSaved(settings); setLoadedApi(api); onSettings?.(settings); } },
      (error: unknown) => {
        if (!current) return;
        if (error instanceof BotsRouteMissing) setMissing(true);
        else setFailed(true);
      },
    );
    return () => { current = false; };
  }, [api, onSettings]);

  if (missing) return null;
  if (!saved) {
    return failed ? (
      <section aria-labelledby={`${id}-title`} className="flex flex-col gap-1" data-bots-read-area={AREA}>
        <h2 id={`${id}-title`} className="text-headline">{COPY.title}</h2>
        <p role="alert" className="text-callout text-muted-foreground">{COPY.failed}</p>
      </section>
    ) : null;
  }

  const state = saved.areas[AREA];
  // Only Telegram is optional: a backend without its separate grant does not report it.
  if (state === undefined) return null;

  const change = async (enabled: boolean) => {
    setFailed(false);
    setRevokePending(null);
    setSaving(true);
    try {
      // Read again: another area's section may have changed which areas are on, and the stored grant, since this one loaded.
      const { revokePending: unfinished, ...stored } = await changeReadArea(api, await api.readSettings(), AREA, enabled);
      if (!alive.current) return;
      setSaved(stored);
      if (unfinished) setRevokePending({ endsAt: (AREA === "telegram" ? saved.telegramExpiresAt : saved.expiresAt) ?? null, retrying: unfinished.retrying });
      onSettings?.(stored);
      onChanged?.(stored);
      setConfirming(false);
    } catch {
      if (!alive.current) return;
      setConfirming(false);
      setFailed(true);
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  const expiresAt = AREA === "telegram" ? saved.telegramExpiresAt : saved.expiresAt;
  const line = state === "on"
    ? (expiresAt == null ? "" : COPY.on(dateOf(expiresAt)))
    : state === "ended" ? COPY.ended : COPY.off;

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3" data-bots-read-area={AREA}>
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-headline">{COPY.title}</h2>
        {line ? <p className="text-callout text-muted-foreground">{line}</p> : null}
        {revokePending ? <p role="status" className="text-callout text-muted-foreground">{READ_REVOKE_PENDING(revokePending.endsAt === null ? undefined : dateOf(revokePending.endsAt), revokePending.retrying)}</p> : null}
      </div>
      {confirming ? (
        <Confirm copy={COPY} busy={saving} onConfirm={() => void change(true)} onCancel={() => setConfirming(false)} />
      ) : (
        <div className="flex flex-wrap gap-2">
          {state === "on" ? (
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void change(false)}>{COPY.turnOff}</Button>
          ) : (
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => { setFailed(false); setConfirming(true); }}>{COPY.allow}</Button>
          )}
          {onNotNow ? <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onNotNow}>{ASK_STRINGS.notNow}</Button> : null}
        </div>
      )}
      {failed ? <p role="alert" className="text-callout text-muted-foreground">{COPY.failed}</p> : null}
      {AREA === "feed_chats" && chatList && loadedApi === api && api.chatReadAccess ? <ChatReadAccess api={api.chatReadAccess} /> : null}
    </section>
  );
}
