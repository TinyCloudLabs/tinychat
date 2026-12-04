// Presentational pieces of the Meeting sources window, so the container and the
// harness fixtures render the same markup. Nothing here fetches or decides:
// state comes in through props, intent goes out through callbacks.
import * as Dialog from "@radix-ui/react-dialog";
import { CalendarIcon, ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, PlugIcon, XIcon } from "lucide-react";
import { useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { aboutHref } from "@/lib/about";
import type { CalendarLinkDisplay } from "@/chat/CalendarLinkSection";
import {
  CALENDAR_LINK_DESCRIPTION,
  CALENDAR_LINK_UNAVAILABLE_COPY,
  GOOGLE_CALENDAR_LINK_CONSENT_COPY,
} from "@/lib/connectors/consentCopy";
import { useSoftTheme } from "../home/softTheme";
import type { MeetingSourceStatus } from "./meetingSourceState";
import "../recorder/final/soft.css";
import "./meetingSources.css";

export function MeetingSourcesWindow({
  open,
  onOpenChange,
  returnFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The entry that opened the window; Radix would look for a Trigger that does not exist. */
  returnFocus: () => HTMLElement | null;
  children: ReactNode;
}) {
  const theme = useSoftTheme();
  const closeRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={`ms-veil ${theme}`} />
        <Dialog.Content
          className={`soft-skin ${theme} ms-window`}
          data-layout="desktop"
          data-testid="meeting-sources-window"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            closeRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = returnFocus();
            if (target?.isConnected) target.focus({ preventScroll: true });
          }}
        >
          <header className="ms-head">
            <span className="ms-tile ms-tile-lg" aria-hidden="true">
              <PlugIcon />
            </span>
            <div className="ms-head-copy">
              <Dialog.Title className="soft-title ms-title">Meeting sources</Dialog.Title>
              <Dialog.Description className="ms-sub">
                Bring meeting notes into your private space. <HowItWorks />
              </Dialog.Description>
            </div>
            <Dialog.Close ref={closeRef} className="ms-close" aria-label="Close">
              <XIcon aria-hidden="true" />
            </Dialog.Close>
          </header>
          <div className="ms-body">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Inline Meeting sources body for the Connectors app screen (AppBar already supplies the heading). */
export function MeetingSourcesPanel({ children }: { children: ReactNode }) {
  const theme = useSoftTheme();
  return (
    <div
      className={`soft-skin ${theme} ms-inline`}
      data-layout="desktop"
      data-testid="meeting-sources-inline"
    >
      <p className="ms-sub ms-inline-sub">
        Bring meeting notes into your private space. <HowItWorks />
      </p>
      <div className="ms-inline-body">{children}</div>
    </div>
  );
}

export interface GmeetNoticesProps {
  /** One line of what the running sync is doing (any run, including one this window did not start). */
  liveLine: string | null;
  /** A press the running sync refused: its progress and the choice to wait. */
  busy: { label: string; queued: boolean; onWait: () => void; onCancel: () => void } | null;
  /** "A Notes sync was interrupted at x/26. Sync now resumes it." */
  interrupted: string | null;
  /** Present when a sync log exists for this account. */
  getLog: (() => string | null) | null;
}

/** Google Meet's engine state under its row. Counters and step names only; no titles or text. */
export function GmeetNotices({ liveLine, busy, interrupted, getLog }: GmeetNoticesProps) {
  const [note, setNote] = useState<string | null>(null);
  const copy = () => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") {
      setNote("Clipboard isn’t available in this browser.");
      return;
    }
    const text = getLog?.() ?? null;
    if (text === null) {
      setNote("No sync log yet.");
      return;
    }
    clipboard.writeText(text).then(
      () => setNote("Sync log copied."),
      () => setNote("Couldn’t copy the sync log."),
    );
  };
  return (
    <>
      {busy ? (
        <div className="ms-desc" role="status" data-testid="gmeet-busy-offer">
          <p>Another Google Meet sync is running{liveLine === null ? "." : ` — ${liveLine}.`}</p>
          {busy.queued ? (
            <p>
              {busy.label} will start when it finishes.{" "}
              <button type="button" className="ms-link" onClick={busy.onCancel}>Cancel</button>
            </p>
          ) : (
            <button type="button" className="ms-btn2" onClick={busy.onWait}>Wait, then run {busy.label}</button>
          )}
        </div>
      ) : (
        liveLine !== null && <p className="ms-desc" role="status" data-testid="gmeet-live-status">{liveLine}</p>
      )}
      {interrupted !== null && !busy && liveLine === null && (
        <p className="ms-desc" role="status" data-testid="gmeet-interrupted">{interrupted}</p>
      )}
      {getLog && (
        <p className="ms-desc">
          <button type="button" className="ms-link" onClick={copy}>Copy sync log</button>
          {note && <span role="status"> {note}</span>}
        </p>
      )}
    </>
  );
}

/** Failures stay monochrome: the icon and the weight carry them, red is only for recording. */
export function InlineError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="ms-row-error">
      <CircleAlertIcon aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function HowItWorks() {
  return (
    <Link to={aboutHref("connectors")} className="ms-link">
      How it works
      <ChevronRightIcon aria-hidden="true" />
    </Link>
  );
}

/** The Capture / Connectors entry card. */
export function MeetingSourcesEntry({
  subtitle,
  summary,
  connected,
  onClick,
  buttonRef,
}: {
  subtitle: string;
  summary: string;
  connected: boolean;
  onClick: () => void;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  const theme = useSoftTheme();
  return (
    <div className={`soft-skin ${theme} ms-entry-host`} data-layout="desktop">
      <button ref={buttonRef} type="button" className="ms-entry" onClick={onClick}>
        <span className="ms-tile ms-tile-lg" aria-hidden="true">
          <PlugIcon />
        </span>
        <span className="ms-entry-copy">
          <b>Meeting sources</b>
          <span className="ms-entry-sub">{subtitle}</span>
          <span className="ms-status" data-tone={connected ? "on" : "off"}>
            <i aria-hidden="true" />
            <span>{summary}</span>
          </span>
        </span>
        <ChevronRightIcon className="ms-entry-chev" aria-hidden="true" />
      </button>
    </div>
  );
}

export interface SourceRowProps {
  id: string;
  name: string;
  description: string;
  Icon: ComponentType<{ className?: string }>;
  comingSoon?: boolean;
  status: MeetingSourceStatus | null;
  /**
   * Whether the connection has been read. Connect is offered only after a confirmed
   * "not connected"; while loading there is no action, and a failed read says so.
   */
  lookup: "loading" | "failed" | "ready";
  connected: boolean;
  /** Connecting or syncing: the primary action is inert and says what is happening. */
  busy: boolean;
  syncing: boolean;
  /** The button label while syncing, e.g. "Syncing 3/12…". */
  syncLabel?: string;
  /** The running sync only joined one another lane owns: Stop would abort nothing, and the row says so. */
  joined?: boolean;
  manageOpen: boolean;
  error?: string | null;
  onConnect: () => void;
  onRetryLookup: () => void;
  onSync: () => void;
  /** Present only where a fresh listing is offered (Google Meet). */
  onFullRescan?: () => void;
  onStop?: () => void;
  onToggleManage: () => void;
  /** Manage panel contents (only rendered when connected and open). */
  manage?: ReactNode;
  /** Always-visible extra block under the row (Calendar autojoin). */
  extra?: ReactNode;
  /** What the sync engine knows about this source right now (Google Meet: live run, wait offer, interrupted Notes, log). */
  notices?: ReactNode;
}

export function SourceRow(props: SourceRowProps) {
  const { id, Icon } = props;
  return (
    <section className="ms-row" aria-labelledby={`ms-${id}`} data-source={id}>
      <span className="ms-tile" aria-hidden="true">
        <Icon />
      </span>
      <div className="ms-row-copy">
        <h4 className="ms-name" id={`ms-${id}`}>
          {props.name}
        </h4>
        <p className="ms-desc">{props.description}</p>
        {props.lookup === "loading" && !props.comingSoon && (
          <p className="ms-status" data-tone="busy" data-testid="ms-lookup-loading">
            <i aria-hidden="true" />
            <span className="ms-sr">Checking {props.name}</span>
          </p>
        )}
        {props.lookup === "ready" && props.status && (
          <p className="ms-status" data-tone={props.status.tone}>
            <i aria-hidden="true" />
            <span>{props.status.text}</span>
          </p>
        )}
        {props.lookup === "failed" && !props.comingSoon && (
          <InlineError>Couldn&apos;t check {props.name}</InlineError>
        )}
        {props.syncing && props.joined && (
          <p className="ms-desc" data-testid="ms-joined-note">
            A sync that started when you opened TinyCloud One is still running — this one joined it rather than
            starting a second pass over the same meetings. It finishes on its own; progress isn’t shown
            for the run that owns it.
          </p>
        )}
        {props.syncing && (
          <span className="ms-sr" aria-live="polite" aria-atomic="true">
            {props.joined ? `Syncing ${props.name} in the background.` : (props.syncLabel ?? "Syncing…")}
          </span>
        )}
        {props.error && <InlineError>{props.error}</InlineError>}
        {props.notices}
      </div>
      <div className="ms-actions">
        {props.comingSoon ? (
          <span className="ms-soon">Coming soon</span>
        ) : props.lookup === "loading" ? null : props.lookup === "failed" ? (
          <button type="button" className="ms-btn2" onClick={props.onRetryLookup}>
            Try again
          </button>
        ) : props.connected ? (
          <>
            {props.onFullRescan && (
              <button
                type="button"
                className="ms-btn2"
                aria-disabled={props.busy}
                onClick={() => {
                  if (!props.busy) props.onFullRescan?.();
                }}
              >
                Full rescan
              </button>
            )}
            <button
              type="button"
              className="ms-btn2"
              aria-disabled={props.busy}
              aria-label={`Sync ${props.name} now`}
              onClick={() => {
                if (!props.busy) props.onSync();
              }}
            >
              {props.syncing ? (props.syncLabel ?? "Syncing…") : "Sync now"}
            </button>
            {props.syncing && !props.joined && props.onStop && (
              <button
                type="button"
                className="ms-btn2"
                aria-label={`Stop syncing ${props.name}`}
                onClick={props.onStop}
              >
                Stop
              </button>
            )}
            <button
              type="button"
              className="ms-btn2"
              aria-expanded={props.manageOpen}
              aria-controls={`msx-${id}`}
              onClick={props.onToggleManage}
            >
              Manage
              <ChevronDownIcon aria-hidden="true" />
            </button>
          </>
        ) : (
          <button
            type="button"
            className="ms-btn1"
            aria-disabled={props.busy}
            onClick={() => {
              if (!props.busy) props.onConnect();
            }}
          >
            {props.busy ? "Connecting…" : "Connect"}
          </button>
        )}
      </div>
      {id === "fireflies" && !props.comingSoon && props.lookup === "ready" && !props.connected && (
        <p className="ms-desc ms-hint">Connecting imports your meetings from Fireflies.</p>
      )}
      {props.connected && props.manageOpen && (
        <div className="ms-panel" id={`msx-${id}`}>
          {props.manage}
        </div>
      )}
      {props.extra}
    </section>
  );
}

// ── Option rows ──────────────────────────────────────────────────────

export function OptionRow({
  title,
  children,
  control,
}: {
  title: string;
  children?: ReactNode;
  control?: ReactNode;
}) {
  return (
    <div className="ms-opt">
      <div className="ms-opt-copy">
        <b>{title}</b>
        {children}
      </div>
      {control}
    </div>
  );
}

export function Switch({
  checked,
  label,
  disabled = false,
  onToggle,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <span
      className="ms-switch-hit"
      data-hit-area=""
      onClick={(event) => {
        if (event.target === event.currentTarget && !disabled) onToggle();
      }}
    >
      <button
        type="button"
        role="switch"
        className="ms-switch"
        aria-checked={checked}
        aria-label={label}
        aria-disabled={disabled}
        onClick={() => {
          if (!disabled) onToggle();
        }}
      />
    </span>
  );
}

export function LinkButton({
  children,
  danger = false,
  disabled = false,
  chevron = false,
  onClick,
}: {
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  chevron?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="ms-link"
      data-danger={danger || undefined}
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {children}
      {chevron && <ChevronRightIcon aria-hidden="true" />}
    </button>
  );
}

/** Calendar autojoin, flat under Google Meet. On is a switch; turning it on goes through the Google connect flow. */
export function CalendarAutojoinRow({
  on,
  disabled,
  scan,
  warning,
  detail,
  onToggle,
}: {
  on: boolean;
  disabled: boolean;
  scan: string;
  warning: string | null;
  detail?: string | null;
  onToggle: () => void;
}) {
  return (
    <div className="ms-extra">
      <div className="ms-opt">
        <div className="ms-opt-copy">
          <b>Calendar autojoin</b>
          <p className="ms-opt-text">
            TinyCloud One&apos;s notetaker joins the Google Meet calls on your calendar and transcribes them.
            Last scan: {scan}.
          </p>
          {detail && <p className="ms-opt-text">{detail}</p>}
          {warning && <InlineError>{warning}</InlineError>}
        </div>
        <Switch checked={on} label="Calendar autojoin" disabled={disabled} onToggle={onToggle} />
      </div>
    </div>
  );
}

/**
 * Link Google Calendar: a row of its own, not part of Google Meet's. Where this server cannot start the
 * Google sign-in there is no Link button, and the row says so.
 */
export function CalendarLinkRow({
  display,
  onLink,
  onUnlink,
  onLinkExisting,
}: {
  display: CalendarLinkDisplay;
  onLink: () => void;
  onUnlink: () => void;
  onLinkExisting: () => void;
}) {
  const busy = display.busy !== null;
  const press = (action: () => void) => () => {
    if (!busy) action();
  };
  return (
    <section className="ms-row" aria-labelledby="ms-calendar-link" data-source="calendar-link">
      <span className="ms-tile" aria-hidden="true">
        <CalendarIcon />
      </span>
      <div className="ms-row-copy">
        <h4 className="ms-name" id="ms-calendar-link">
          {GOOGLE_CALENDAR_LINK_CONSENT_COPY.heading}
        </h4>
        <p className="ms-desc">{CALENDAR_LINK_DESCRIPTION}</p>
        <p className="ms-status" data-tone={display.label === "Loading…" ? "busy" : display.label === "Linked" ? "on" : "off"}>
          <i aria-hidden="true" />
          <span>{display.label}</span>
        </p>
        {display.unavailable && <p className="ms-desc">{CALENDAR_LINK_UNAVAILABLE_COPY}</p>}
        {display.notice && (
          <p className="ms-desc" role="status">
            {display.notice}
          </p>
        )}
        {display.error && <InlineError>{display.error}</InlineError>}
      </div>
      <div className="ms-actions">
        {display.canLinkExisting && (
          <button type="button" className="ms-btn2" aria-disabled={busy} onClick={press(onLinkExisting)}>
            {display.busy === "backfill" ? "Linking notes…" : "Link existing notes"}
          </button>
        )}
        {display.connect && (
          <button
            type="button"
            className={display.connect === "Link" ? "ms-btn1" : "ms-btn2"}
            aria-disabled={busy}
            onClick={press(onLink)}
          >
            {display.connect}
          </button>
        )}
        {display.canUnlink && (
          <button type="button" className="ms-btn2" aria-disabled={busy} onClick={press(onUnlink)}>
            {display.busy === "unlink" ? "Unlinking…" : "Unlink"}
          </button>
        )}
      </div>
    </section>
  );
}

/** "Also delete the synced meetings": offered only when there are some, and locked once a teardown has begun. */
export function DisconnectDataChoice({
  name,
  oauth,
  itemCount,
  checked,
  disabled,
  onChange,
}: {
  name: string;
  oauth: boolean;
  itemCount: number;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  if (itemCount <= 0) return null;
  return (
    <label className="ms-confirm-choice">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        Also delete the {itemCount} synced {itemCount === 1 ? "meeting" : "meetings"} from my space.{" "}
        {oauth
          ? "They are removed along with their transcripts."
          : `The deletion is recorded with the server first, so a late ${name} notification can’t bring them back.`}
      </span>
    </label>
  );
}
