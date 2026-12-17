// Main's read settings, shown in Main's chat sheet next to Web access: Meetings, Feed and chats, and Telegram.
// Primary areas (Meetings, Feed and chats) are 1-tap toggles backed by a 90-day renewable delegation; Telegram goes
// directly to OpenKey's consent screen for a separate grant of up to 30 days.
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ASK_STRINGS } from "./askStrings";
import { BotsRouteMissing } from "./botsApi";
import { FEED_CHATS_ACCESS_STRINGS, FILES_ACCESS_STRINGS, MEETINGS_ACCESS_STRINGS, READ_REVOKE_PENDING, TELEGRAM_ACCESS_STRINGS } from "./botsStrings";
import { ChatReadAccess } from "./ChatReadAccess";
import type { ReadArea } from "./trustbotReadAreas";
import { changeReadArea, type ReadAreaApi, type ReadSettings } from "./trustbotReadGrant";

export type MeetingsAccessApi = ReadAreaApi;

type AccessCopy = Record<Exclude<keyof typeof MEETINGS_ACCESS_STRINGS, "on">, string> & { on(date: string): string };
const dateOf = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });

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

export function FilesAccess(props: AccessProps) {
  return <ReadAreaAccess {...props} area="files" copy={FILES_ACCESS_STRINGS} />;
}

export function TelegramAccess({ scopeShown, ...props }: Omit<AccessProps, "onSettings"> & { scopeShown?: boolean }) {
  return <ReadAreaAccess {...props} area="telegram" copy={TELEGRAM_ACCESS_STRINGS} disclosure={scopeShown ? undefined : TELEGRAM_ACCESS_STRINGS.confirmBody} />;
}

/** Renders nothing while loading and when the service answers 404 (the feature is not on for this account). */
function ReadAreaAccess({ api, area: AREA, copy: COPY, onSettings, onChanged, onNotNow, chatList = true, disclosure }: AccessProps & {
  area: ReadArea; copy: AccessCopy; disclosure?: string;
}) {
  const id = useId();
  const [saved, setSaved] = useState<ReadSettings | null>(null);
  const [loadedApi, setLoadedApi] = useState<MeetingsAccessApi | null>(null);
  const [missing, setMissing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  // Set after an Off the node did not confirm: when the grant ends by itself, in ms (null when not known), and whether it is kept for a retry.
  const [revokePending, setRevokePending] = useState<{ endsAt: number | null } | null>(null);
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
      if (unfinished) setRevokePending({ endsAt: (AREA === "telegram" ? saved.telegramExpiresAt : saved.expiresAt) ?? null });
      onSettings?.(stored);
      onChanged?.(stored);
    } catch {
      if (!alive.current) return;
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
        {disclosure && state !== "on" ? <p className="text-callout text-muted-foreground">{disclosure}</p> : null}
        {revokePending ? <p role="status" className="text-callout text-muted-foreground">{READ_REVOKE_PENDING(revokePending.endsAt === null ? undefined : dateOf(revokePending.endsAt))}</p> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {state === "on" ? (
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void change(false)}>{COPY.turnOff}</Button>
        ) : (
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void change(true)}>{COPY.allow}</Button>
        )}
        {onNotNow ? <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onNotNow}>{ASK_STRINGS.notNow}</Button> : null}
      </div>
      {failed ? <p role="alert" className="text-callout text-muted-foreground">{COPY.failed}</p> : null}
      {AREA === "telegram" && state === "on" && chatList && loadedApi === api && api.telegramChatReadAccess ? (
        <ChatReadAccess api={api.telegramChatReadAccess} telegram />
      ) : null}
      {AREA === "feed_chats" && chatList && loadedApi === api && api.chatReadAccess ? <ChatReadAccess api={api.chatReadAccess} /> : null}
    </section>
  );
}
