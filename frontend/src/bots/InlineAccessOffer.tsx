// Compact 1-tap inline permission offer cards rendered beneath TrustBot's newest reply.
// Zero nested Confirm/Warning dialogs, zero Settings detours.
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ACCESS_OFFER_STRINGS as COPY } from "./botsStrings";
import type { MeetingsAccessApi } from "./MeetingsAccess";
import { changeReadArea, type ReadSettings } from "./trustbotReadGrant";
import type { WebAccessApi } from "./WebAccess";
import { accessOfferKey, listedHost, MAX_WEB_HOSTS, type AccessOffer } from "./webHost";

export interface InlineAccessOfferProps {
  offer: AccessOffer;
  meetings?: MeetingsAccessApi;
  webAccess?: WebAccessApi;
  onReadChanged?: (stored: ReadSettings) => void;
  onWebChanged?: () => void;
  onGranted: () => void;
  onDismiss: () => void;
}

export function InlineAccessOffer({ offer, meetings, webAccess, onReadChanged, onWebChanged, onGranted, onDismiss }: InlineAccessOfferProps) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  if (offer.kind === "read_area" && !meetings) return null;
  if ((offer.kind === "web_off" || offer.kind === "web_site") && !webAccess) return null;

  const canonicalHost = offer.kind === "web_site"
    ? listedHost(offer.host)
    : offer.kind === "web_off" && offer.host !== undefined
      ? listedHost(offer.host)
      : undefined;
  if (offer.kind === "web_site" && (!canonicalHost || canonicalHost !== offer.host)) return null;
  if (offer.kind === "web_off" && offer.host !== undefined && (!canonicalHost || canonicalHost !== offer.host)) return null;

  const run = async (work: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await work();
      if (!alive.current) return;
      if (ok) onGranted();
    } catch {
      if (alive.current) setError(COPY.failed);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const allowReadArea = () => run(async () => {
    if (offer.kind !== "read_area" || !meetings) return false;
    const latest = await meetings.readSettings();
    const { revokePending: _, ...stored } = await changeReadArea(meetings, latest, offer.area, true);
    if (!alive.current) return false;
    onReadChanged?.(stored);
    return stored.areas[offer.area] === "on";
  });

  const allowListedHost = async (): Promise<boolean> => {
    if (!canonicalHost || !webAccess) return false;
    const current = await webAccess.getMainWeb();
    if (current.mode === "any") return true;
    const existing = current.mode === "listed" ? current.hosts : [];
    const nextHosts = existing.includes(canonicalHost) ? existing : [...existing, canonicalHost];
    if (nextHosts.length > MAX_WEB_HOSTS) {
      if (alive.current) setError(COPY.hostLimit);
      return false;
    }
    // Preserves listed mode and merges into existing hosts; never widens listed -> any.
    await webAccess.setMainWeb({ mode: "listed", hosts: nextHosts });
    onWebChanged?.();
    return true;
  };

  const allowWebSite = () => run(async () => {
    if (offer.kind !== "web_site") return false;
    return allowListedHost();
  });

  const allowWebOff = (mode: "listed" | "any") => run(async () => {
    if (offer.kind !== "web_off" || !webAccess) return false;
    if (mode === "listed") return allowListedHost();
    await webAccess.setMainWeb({ mode: "any", hosts: [] });
    onWebChanged?.();
    return true;
  });

  const title = offer.kind === "read_area"
    ? offer.area === "meetings"
      ? COPY.meetingsTitle
      : offer.area === "files"
        ? COPY.filesTitle
        : COPY.feedChatsTitle
    : offer.kind === "web_site"
      ? COPY.webSiteTitle(canonicalHost!)
      : COPY.webOffTitle;

  const endedLine = offer.kind === "read_area" && offer.reason === "ended"
    ? offer.area === "meetings"
      ? COPY.meetingsEnded
      : offer.area === "files"
        ? COPY.filesEnded
        : COPY.feedChatsEnded
    : null;

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-access-offer={offer.kind}
      data-access-offer-key={accessOfferKey(offer)}
      className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-4"
    >
      <div className="flex flex-col gap-1">
        <p id={`${id}-title`} className="text-headline">{title}</p>
        {endedLine ? <p className="text-callout text-muted-foreground">{endedLine}</p> : null}
        {offer.outside ? <p className="text-callout text-muted-foreground" data-offer-outside="">{COPY.outside}</p> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {offer.kind === "read_area" ? (
          <Button type="button" size="sm" disabled={busy} onClick={() => void allowReadArea()}>
            {offer.area === "meetings" ? COPY.allowMeetings : offer.area === "files" ? COPY.allowFiles : COPY.allowFeedChats}
          </Button>
        ) : offer.kind === "web_site" ? (
          <Button type="button" size="sm" disabled={busy} onClick={() => void allowWebSite()}>
            {COPY.allowHost(canonicalHost!)}
          </Button>
        ) : canonicalHost ? (
          <>
            <Button type="button" size="sm" disabled={busy} onClick={() => void allowWebOff("listed")}>
              {COPY.allowHost(canonicalHost)}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void allowWebOff("any")}>
              {COPY.allowAnySite}
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" disabled={busy} onClick={() => void allowWebOff("any")}>
            {COPY.allowWebAccess}
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
          {COPY.notNow}
        </Button>
      </div>
      {error ? <p role="alert" className="text-callout text-muted-foreground">{error}</p> : null}
    </section>
  );
}
