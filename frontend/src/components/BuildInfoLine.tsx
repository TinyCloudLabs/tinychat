// The build line (TC-840): one muted, selectable line — target, version,
// build number and commit — at the foot of the boot surface, the desktop
// sidebar and the bottom of Settings. Click copies it; double-click (or
// Shift+Enter / Shift+Space) checks for updates inline without shifting height.
import { useContext, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";

import { resolveBuildInfo } from "@/lib/buildInfo";
import { copyText } from "@/lib/copyText";
import {
  formatDownloadProgress,
  getDesktopUpdateState,
  installDesktopUpdate,
  subscribeDesktopUpdate,
  type DesktopUpdateState,
} from "@/lib/desktopUpdate";
import { PlatformContext } from "@/lib/platform";
import { applyUpdate } from "@/lib/pwa";
import { checkForUpdate, desktopUpdateChannel, openDesktopRelease } from "@/lib/updateCheck";
import { cn } from "@/lib/utils";

const COPY_DEBOUNCE_MS = 260;
const COPIED_RESET_MS = 1600;
const UP_TO_DATE_RESET_MS = 3000;
const NOTICE_RESET_MS = 3500;
const CHECK_TIMEOUT_MS = 10_000;
const IDLE_DESKTOP_UPDATE: DesktopUpdateState = { phase: "idle" };
const noopSubscribe = () => () => {};
const getIdleDesktopUpdateState = () => IDLE_DESKTOP_UPDATE;

type Status =
  | { readonly kind: "idle" }
  | { readonly kind: "copied" }
  | { readonly kind: "checking" }
  | { readonly kind: "up-to-date"; readonly currentVersion?: string }
  | { readonly kind: "available"; readonly source: "web" }
  | {
      readonly kind: "available";
      readonly source: "desktop";
      readonly version: string;
      readonly tag: string;
      readonly canAutoUpdate: boolean;
      readonly readyToInstall: boolean;
      readonly recordingBlocked: boolean;
    }
  | { readonly kind: "install-error"; readonly version: string; readonly tag: string }
  | { readonly kind: "recording-blocked"; readonly version: string }
  | { readonly kind: "store" }
  | { readonly kind: "error" };

const ACTION_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-0.5 font-medium text-foreground underline underline-offset-2 hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0 fine:min-w-0";

function statusAnnouncement(status: Status): string {
  switch (status.kind) {
    case "idle":
      return "";
    case "copied":
      return "Build information copied to clipboard";
    case "checking":
      return "Checking for updates";
    case "up-to-date":
      return status.currentVersion ? `Up to date on ${desktopUpdateChannel(status.currentVersion)}` : "Up to date";
    case "available":
      if (status.source === "desktop") {
        return status.recordingBlocked
          ? `Update available, version ${status.version}. Finish recording to update`
          : `Update available, version ${status.version}`;
      }
      return "Update available";
    case "install-error":
      return "Couldn't install update";
    case "recording-blocked":
      return `Update available, version ${status.version}. Finish recording to update`;
    case "store":
      return "Check your app store for updates";
    case "error":
      return "Couldn't check for updates";
  }
}

export function BuildInfoLine({ className }: { className?: string }) {
  const platform = useContext(PlatformContext);
  const desktopState = useSyncExternalStore(
    platform === "tauri" ? subscribeDesktopUpdate : noopSubscribe,
    platform === "tauri" ? getDesktopUpdateState : getIdleDesktopUpdateState,
    getIdleDesktopUpdateState,
  );
  // Empty until the first resolve lands. min-h-[6em] reserves ~4 lines at the
  // line's own font size: at 200% text on a phone the full native line (build
  // number, bundle id and sha) still fits inside it, so the footer — and the
  // centred content the footer's row shares space with — never moves.
  const [line, setLine] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [startingInstall, setStartingInstall] = useState(false);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const checkTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(clickTimer.current);
      clearTimeout(resetTimer.current);
      clearTimeout(checkTimeout.current);
    };
  }, []);

  useEffect(() => {
    let live = true;
    void resolveBuildInfo(platform).then((text) => {
      if (live) setLine(text);
    });
    return () => {
      live = false;
    };
  }, [platform]);

  const scheduleReset = (ms: number) => {
    clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => {
      if (mounted.current) setStatus({ kind: "idle" });
    }, ms);
  };

  const copyNow = () => {
    if (!line || inFlight.current) return;
    void copyText(line).then((ok) => {
      if (!ok || !mounted.current || inFlight.current) return;
      setStatus({ kind: "copied" });
      scheduleReset(COPIED_RESET_MS);
    });
  };

  const startUpdateCheck = () => {
    clearTimeout(clickTimer.current);
    clickTimer.current = undefined;
    if (!line || inFlight.current) return;
    inFlight.current = true;
    clearTimeout(resetTimer.current);
    clearTimeout(checkTimeout.current);
    setStatus({ kind: "checking" });

    let settled = false;
    const finish = (next: Status, resetMs?: number) => {
      if (settled) return;
      settled = true;
      inFlight.current = false;
      clearTimeout(checkTimeout.current);
      if (!mounted.current) return;
      setStatus(next);
      if (resetMs !== undefined) scheduleReset(resetMs);
    };

    checkTimeout.current = setTimeout(() => {
      finish({ kind: "error" }, NOTICE_RESET_MS);
    }, CHECK_TIMEOUT_MS);

    void checkForUpdate(platform).then(
      (outcome) => {
        if (outcome.status === "available") {
          finish(
            outcome.source === "desktop"
              ? {
                  kind: "available",
                  source: "desktop",
                  version: outcome.version,
                  tag: outcome.tag,
                  canAutoUpdate: outcome.canAutoUpdate === true,
                  readyToInstall: outcome.readyToInstall === true,
                  recordingBlocked: outcome.recordingBlocked === true,
                }
              : { kind: "available", source: "web" },
          );
          return;
        }
        if (outcome.status === "up-to-date") {
          finish({ kind: "up-to-date", currentVersion: outcome.currentVersion }, UP_TO_DATE_RESET_MS);
          return;
        }
        if (outcome.status === "store") {
          finish({ kind: "store" }, NOTICE_RESET_MS);
          return;
        }
        finish({ kind: "error" }, NOTICE_RESET_MS);
      },
      () => {
        finish({ kind: "error" }, NOTICE_RESET_MS);
      },
    );
  };

  const runDesktopInstall = (version: string, tag: string) => {
    if (startingInstall) return;
    clearTimeout(resetTimer.current);
    setStartingInstall(true);
    void installDesktopUpdate().then((result) => {
      if (!mounted.current) return;
      setStartingInstall(false);
      if (result === "recording_in_progress") {
        setStatus({ kind: "recording-blocked", version });
        return;
      }
      if (result === "no_update") {
        setStatus({ kind: "up-to-date" });
        scheduleReset(UP_TO_DATE_RESET_MS);
        return;
      }
      if (result === "error") {
        setStatus({ kind: "install-error", version, tag });
      }
    });
  };

  const openReleaseFallback = (tag: string) => {
    void openDesktopRelease(tag).catch(() => {
      if (!mounted.current) return;
      setStatus({ kind: "error" });
      scheduleReset(NOTICE_RESET_MS);
    });
  };

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) {
      if (event.shiftKey) {
        startUpdateCheck();
      } else {
        copyNow();
      }
      return;
    }
    if (event.detail >= 2) {
      startUpdateCheck();
      return;
    }
    clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => {
      clickTimer.current = undefined;
      copyNow();
    }, COPY_DEBOUNCE_MS);
  };

  const handleDoubleClick = () => {
    startUpdateCheck();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.shiftKey && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      startUpdateCheck();
    }
  };

  const containerClass = cn(
    "tap-transparent flex min-h-[max(2.75rem,6em)] w-full select-text items-center justify-center text-center text-meta leading-snug text-muted-foreground transition-colors",
    className,
  );
  const liveAnnouncement = (
    /* fixed: an sr-only absolute span with no positioned ancestor resolves
       against the document and would extend its scrollable overflow. */
    <span className="sr-only fixed" aria-live="polite" aria-atomic="true">
      {statusAnnouncement(status)}
    </span>
  );

  // Live desktop updater state takes priority over idle/stale copy so the user sees progress and one-click restart
  // even if the background timer found the update before they double-clicked.
  if (platform === "tauri") {
    if (desktopState.phase === "downloading") {
      const pct = formatDownloadProgress(desktopState.downloadedBytes, desktopState.totalBytes);
      const text = pct
        ? `Downloading v${desktopState.version} (${pct})…`
        : `Downloading v${desktopState.version}…`;
      return (
        <div data-testid="build-info" className={cn(containerClass, "flex-wrap gap-x-2 gap-y-1")}>
          <span>{text}</span>
          <span className="sr-only fixed" aria-live="polite" aria-atomic="true">{text}</span>
        </div>
      );
    }
    if (desktopState.phase === "installing") {
      const text = `Installing v${desktopState.version}…`;
      return (
        <div data-testid="build-info" className={cn(containerClass, "flex-wrap gap-x-2 gap-y-1")}>
          <span>{text}</span>
          <span className="sr-only fixed" aria-live="polite" aria-atomic="true">{text}</span>
        </div>
      );
    }
    if (desktopState.phase === "ready" && status.kind !== "install-error") {
      const version = desktopState.version;
      const tag = `exo-desktop@${version}`;
      const text = desktopState.recordingBlocked
        ? `Update available (v${version}) · Finish recording to update`
        : `Update available (v${version})`;
      return (
        <div data-testid="build-info" className={cn(containerClass, "flex-wrap gap-x-2 gap-y-1")}>
          <span>{text}</span>
          {!desktopState.recordingBlocked && (
            <button
              type="button"
              disabled={startingInstall}
              onClick={() => runDesktopInstall(version, tag)}
              className={ACTION_BUTTON_CLASS}
            >
              Restart to update
            </button>
          )}
          <span className="sr-only fixed" aria-live="polite" aria-atomic="true">{text}</span>
        </div>
      );
    }
  }

  if (status.kind === "install-error") {
    return (
      <div data-testid="build-info" className={cn(containerClass, "flex-wrap gap-x-2 gap-y-1")}>
        <span>Couldn&apos;t install update</span>
        <button
          type="button"
          onClick={() => openReleaseFallback(status.tag)}
          className={ACTION_BUTTON_CLASS}
        >
          View release
        </button>
        {liveAnnouncement}
      </div>
    );
  }

  if (status.kind === "recording-blocked") {
    return (
      <div data-testid="build-info" className={cn(containerClass, "flex-wrap gap-x-2 gap-y-1")}>
        <span>{`Update available (v${status.version}) · Finish recording to update`}</span>
        {liveAnnouncement}
      </div>
    );
  }

  if (status.kind === "available") {
    const label =
      status.source === "desktop"
        ? status.recordingBlocked
          ? `Update available (v${status.version}) · Finish recording to update`
          : `Update available (v${status.version})`
        : "Update available";
    return (
      <div data-testid="build-info" className={cn(containerClass, "flex-wrap gap-x-2 gap-y-1")}>
        <span>{label}</span>
        {status.source === "web" ? (
          <button
            type="button"
            onClick={() => applyUpdate()}
            className={ACTION_BUTTON_CLASS}
          >
            Reload
          </button>
        ) : status.canAutoUpdate ? (
          !status.recordingBlocked && (
            <button
              type="button"
              disabled={startingInstall}
              onClick={() => runDesktopInstall(status.version, status.tag)}
              className={ACTION_BUTTON_CLASS}
            >
              {status.readyToInstall ? "Restart to update" : "Update"}
            </button>
          )
        ) : (
          <button
            type="button"
            onClick={() => openReleaseFallback(status.tag)}
            className={ACTION_BUTTON_CLASS}
          >
            View release
          </button>
        )}
        {liveAnnouncement}
      </div>
    );
  }

  const display =
    status.kind === "copied"
      ? "Copied"
      : status.kind === "checking"
        ? "Checking for updates…"
        : status.kind === "up-to-date"
          ? statusAnnouncement(status)
          : status.kind === "store"
            ? "Check your app store for updates"
            : status.kind === "error"
              ? "Couldn't check for updates"
              : line;

  return (
    <button
      type="button"
      data-testid="build-info"
      aria-label={
        status.kind === "copied"
          ? "Build information copied"
          : `Build info: ${line}. Click to copy, double-click or Shift+Enter to check for updates.`
      }
      disabled={!line}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        containerClass,
        "hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
      )}
    >
      {display}
      {liveAnnouncement}
    </button>
  );
}
