// Permission settings describe what the primary assistant may use. They do not prove a source is synced.
import { useEffect, useState } from "react";
import { ArrowRightIcon, BarChart2Icon, ChevronDownIcon, FileTextIcon, GlobeIcon, MessageSquareIcon, SendIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { BotsRouteMissing, type MainWebSettings } from "./botsApi";
import { BOTS_STRINGS } from "./botsStrings";
import { FeedChatsAccess, FilesAccess, MeetingsAccess, TelegramAccess, type MeetingsAccessApi } from "./MeetingsAccess";
import { changeReadArea, type ReadSettings } from "./trustbotReadGrant";
import type { ReadArea } from "./trustbotReadAreas";
import { WebAccess, type WebAccessApi } from "./WebAccess";

export interface ConnectAppsSectionProps {
  meetings?: MeetingsAccessApi;
  webAccess?: WebAccessApi;
  readSettings: ReadSettings | null;
  revision: number;
  webRevision: number;
  onReadSettings: (stored: ReadSettings) => void;
  onReadChanged: (stored: ReadSettings) => void;
  onWebChanged?: () => void;
}

type AppRowKey = "meetings" | "feed_chats" | "files" | "web" | "telegram";

export function ConnectAppsSection({
  meetings,
  webAccess,
  readSettings,
  revision,
  webRevision,
  onReadSettings,
  onReadChanged,
  onWebChanged,
}: ConnectAppsSectionProps) {
  const [webSettings, setWebSettings] = useState<MainWebSettings | null>(null);
  const [webMissing, setWebMissing] = useState(false);
  const [expanded, setExpanded] = useState<AppRowKey | null>(null);
  const [busyRow, setBusyRow] = useState<ReadArea | null>(null);
  const [failedRow, setFailedRow] = useState<ReadArea | null>(null);

  useEffect(() => {
    if (!webAccess) {
      setWebSettings(null);
      return;
    }
    setWebSettings(null);
    const controller = new AbortController();
    webAccess.getMainWeb(controller.signal).then(
      (stored) => {
        if (!controller.signal.aborted) {
          setWebSettings(stored);
          setWebMissing(false);
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof BotsRouteMissing) setWebMissing(true);
      },
    );
    return () => controller.abort();
  }, [webAccess, webRevision]);

  useEffect(() => {
    if (!meetings || readSettings) return;
    let alive = true;
    meetings.readSettings().then(
      (stored) => { if (alive) onReadSettings(stored); },
      () => {},
    );
    return () => { alive = false; };
  }, [meetings, readSettings, onReadSettings]);

  const hasWeb = Boolean(webAccess) && !webMissing;
  if (!meetings && !hasWeb) return null;

  const areas = readSettings?.areas;
  const hasFiles = Boolean(meetings) && areas?.files !== undefined;
  const hasTelegram = Boolean(meetings) && areas?.telegram !== undefined;

  const webAllowed = hasWeb && webSettings?.available && webSettings.mode !== "off";
  const known = (!meetings || areas) && (!hasWeb || webSettings);
  const allowedCount =
    (areas?.meetings === "on" ? 1 : 0) +
    (areas?.feed_chats === "on" ? 1 : 0) +
    (hasFiles && areas?.files === "on" ? 1 : 0) +
    (webAllowed ? 1 : 0) +
    (hasTelegram && areas?.telegram === "on" ? 1 : 0);

  const toggleExpand = (row: AppRowKey) => setExpanded((cur) => (cur === row ? null : row));

  const allowArea = async (area: ReadArea) => {
    if (!meetings || busyRow) return;
    setBusyRow(area);
    setFailedRow(null);
    try {
      const latest = await meetings.readSettings();
      const { revokePending: _, ...stored } = await changeReadArea(meetings, latest, area, true);
      onReadChanged(stored);
    } catch {
      setFailedRow(area);
      setExpanded(area);
    } finally {
      setBusyRow(null);
    }
  };

  const renderAreaAction = (area: ReadArea, switchStyle = false) => {
    const state = areas?.[area];
    const busy = busyRow !== null;
    if (!state) return <span className="text-meta text-muted-foreground">Unknown</span>;
    if (state === "on") {
      return (
        <button
          type="button"
          onClick={() => toggleExpand(area)}
          aria-expanded={expanded === area}
          className="tap-transparent inline-flex min-h-11 items-center gap-1.5 rounded-xl px-2 py-1 text-meta font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-8"
        >
          <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
          <span>Allowed</span>
          <ChevronDownIcon aria-hidden className={cn("size-3.5 transition-transform", expanded === area && "rotate-180")} />
        </button>
      );
    }
    if (state === "ended") {
      return (
        <button
          type="button"
          disabled={busy}
          onClick={() => void allowArea(area)}
          data-connect-action="authorize"
          className="tap-transparent inline-flex min-h-11 items-center gap-1 rounded-xl bg-[#1a7fe8] px-3 py-1 text-meta font-medium text-white transition-colors hover:bg-[#156fc9] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-8 fine:px-2.5"
        >
          <span>Authorize</span>
          <ArrowRightIcon aria-hidden className="size-3" />
        </button>
      );
    }
    if (switchStyle) {
      return (
        <button
          type="button"
          role="switch"
          aria-checked={false}
          aria-label={area === "telegram" ? "Telegram" : "Toggle"}
          disabled={busy}
          onClick={() => void allowArea(area)}
          data-connect-action="switch"
          className="tap-transparent inline-flex min-h-11 items-center gap-1.5 px-1 text-meta font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-8"
        >
          <span>Off</span>
          <span aria-hidden className="relative inline-flex h-4 w-7 items-center rounded-full bg-border p-0.5 transition-colors">
            <span className="size-3 rounded-full bg-background shadow-xs" />
          </span>
        </button>
      );
    }
    return (
      <button
        type="button"
        disabled={busy}
        onClick={() => void allowArea(area)}
        data-connect-action="connect"
        className="tap-transparent inline-flex min-h-11 items-center rounded-xl border border-border bg-background px-3 py-1 text-meta font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-8 fine:px-2.5"
      >
        Allow
      </button>
    );
  };

  return (
    <section aria-label="Agent access" className="flex flex-col gap-3" data-connect-apps="">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-headline font-medium text-foreground">Agent access</h2>
        <span className="text-meta text-muted-foreground" data-connect-apps-count="">
          {known ? `${allowedCount} allowed` : "Status unknown"}
        </span>
      </div>

      <p className="text-meta leading-relaxed text-muted-foreground">
        Allowing access doesn’t sync an account. Your assistant sends what it reads to the model that answers you.
      </p>
      <div className="flex flex-col gap-1.5">
        {meetings ? (
          <div className="flex flex-col gap-2" data-connect-app-row="meetings">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleExpand("meetings")}
                aria-expanded={expanded === "meetings"}
                className="tap-transparent flex min-h-11 min-w-0 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
              >
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#f7d6c8] text-[#b96b45] dark:bg-[#4a2e22] dark:text-[#f7bfa8]">
                  <BarChart2Icon className="size-4" />
                </span>
                <span className="truncate text-callout font-medium text-foreground">Meetings</span>
              </button>
              {renderAreaAction("meetings")}
            </div>
            <p className="pl-10 text-meta leading-relaxed text-muted-foreground">Saved notes and transcripts. Upcoming calendar events aren’t available here.</p>
            {failedRow === "meetings" ? (
              <p role="alert" className="text-meta text-muted-foreground">{BOTS_STRINGS.errors.failed}</p>
            ) : null}
            {expanded === "meetings" ? (
              <div className="rounded-xl border border-border/70 bg-background p-3">
                <MeetingsAccess key={`meetings-${revision}`} api={meetings} onSettings={onReadSettings} onChanged={onReadChanged} />
              </div>
            ) : null}
          </div>
        ) : null}

        {meetings ? (
          <div className="flex flex-col gap-2" data-connect-app-row="feed_chats">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleExpand("feed_chats")}
                aria-expanded={expanded === "feed_chats"}
                className="tap-transparent flex min-h-11 min-w-0 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
              >
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#fde2e3] text-[#c94f68] dark:bg-[#4a2229] dark:text-[#f8a8b7]">
                  <MessageSquareIcon className="size-4" />
                </span>
                <span className="truncate text-callout font-medium text-foreground">Feed &amp; chats</span>
              </button>
              {renderAreaAction("feed_chats")}
            </div>
            <p className="pl-10 text-meta leading-relaxed text-muted-foreground">Cards and AI chats. For private posts, use Posting rules in your Feed.</p>
            {failedRow === "feed_chats" ? (
              <p role="alert" className="text-meta text-muted-foreground">{BOTS_STRINGS.errors.failed}</p>
            ) : null}
            {expanded === "feed_chats" ? (
              <div className="rounded-xl border border-border/70 bg-background p-3">
                <FeedChatsAccess key={`feed-${revision}`} api={meetings} onSettings={onReadSettings} onChanged={onReadChanged} />
              </div>
            ) : null}
          </div>
        ) : null}

        {hasFiles && meetings ? (
          <div className="flex flex-col gap-2" data-connect-app-row="files">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleExpand("files")}
                aria-expanded={expanded === "files"}
                className="tap-transparent flex min-h-11 min-w-0 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
              >
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#ede9fe] text-[#6d28d9] dark:bg-[#2e1f4d] dark:text-[#c4b5fd]">
                  <FileTextIcon className="size-4" />
                </span>
                <span className="truncate text-callout font-medium text-foreground">Uploaded files</span>
              </button>
              {renderAreaAction("files")}
            </div>
            <p className="pl-10 text-meta leading-relaxed text-muted-foreground">Documents you’ve uploaded to TinyCloud.</p>
            {failedRow === "files" ? (
              <p role="alert" className="text-meta text-muted-foreground">{BOTS_STRINGS.errors.failed}</p>
            ) : null}
            {expanded === "files" ? (
              <div className="rounded-xl border border-border/70 bg-background p-3">
                <FilesAccess key={`files-${revision}`} api={meetings} onSettings={onReadSettings} onChanged={onReadChanged} />
              </div>
            ) : null}
          </div>
        ) : null}

        {hasWeb && webAccess ? (
          <div className="flex flex-col gap-2" data-connect-app-row="web">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleExpand("web")}
                aria-expanded={expanded === "web"}
                className="tap-transparent flex min-h-11 min-w-0 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
              >
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#d8f3dc] text-[#2f9d54] dark:bg-[#1d4227] dark:text-[#86e39d]">
                  <GlobeIcon className="size-4" />
                </span>
                <span className="truncate text-callout font-medium text-foreground">Web access</span>
              </button>
              {!webSettings || !webSettings.available ? (
                <button type="button" className="min-h-11 text-meta text-muted-foreground" aria-expanded={expanded === "web"} onClick={() => toggleExpand("web")}>
                  {webSettings ? "Unavailable" : "Unknown"}
                </button>
              ) : webAllowed ? (
                <button
                  type="button"
                  onClick={() => toggleExpand("web")}
                  aria-expanded={expanded === "web"}
                  className="tap-transparent inline-flex min-h-11 items-center gap-1.5 rounded-xl px-2 py-1 text-meta font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-8"
                >
                  <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
                  <span>{webSettings.mode === "any" ? "Allowed" : "Selected sites"}</span>
                  <ChevronDownIcon aria-hidden className={cn("size-3.5 transition-transform", expanded === "web" && "rotate-180")} />
                </button>
              ) : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={false}
                  aria-label="Web access"
                  onClick={() => toggleExpand("web")}
                  data-connect-action="switch"
                  className="tap-transparent inline-flex min-h-11 items-center gap-1.5 px-1 text-meta font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-8"
                >
                  <span>Off</span>
                  <span aria-hidden className="relative inline-flex h-4 w-7 items-center rounded-full bg-border p-0.5 transition-colors">
                    <span className="size-3 rounded-full bg-background shadow-xs" />
                  </span>
                </button>
              )}
            </div>
            {expanded === "web" ? (
              <div className="rounded-xl border border-border/70 bg-background p-3">
                <WebAccess
                  key={`web-${webRevision}`}
                  api={webAccess}
                  onMissing={() => setWebMissing(true)}
                  onChanged={(stored) => {
                    setWebSettings(stored);
                    onWebChanged?.();
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {hasTelegram && meetings ? (
          <div className="flex flex-col gap-2" data-connect-app-row="telegram">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleExpand("telegram")}
                aria-expanded={expanded === "telegram"}
                className="tap-transparent flex min-h-11 min-w-0 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
              >
                <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-[#dbeafe] text-[#2563eb] dark:bg-[#1e3554] dark:text-[#93c5fd]">
                  <SendIcon className="size-4" />
                </span>
                <span className="truncate text-callout font-medium text-foreground">Telegram</span>
              </button>
              {renderAreaAction("telegram", true)}
            </div>
            <p className="pl-10 text-meta leading-relaxed text-muted-foreground">With separate OpenKey approval, your assistant can read all Telegram chats collected by TinyCloud Inbox for up to 30 days, including new chats unless you exclude them.</p>
            {failedRow === "telegram" ? (
              <p role="alert" className="text-meta text-muted-foreground">{BOTS_STRINGS.errors.failed}</p>
            ) : null}
            {expanded === "telegram" ? (
              <div className="rounded-xl border border-border/70 bg-background p-3">
                <TelegramAccess key={`telegram-${revision}`} api={meetings} onChanged={onReadChanged} />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
