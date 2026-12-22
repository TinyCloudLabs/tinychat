// TinyCloud One > Check for Updates… in the desktop app's menu bar (desktop/src-tauri/src/app_menu.rs).
// One dialog: a second Check for Updates… while it is open checks again in place, and an answer
// that arrives after a newer check started is dropped.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  formatDownloadProgress,
  getDesktopUpdateState,
  installDesktopUpdate,
  subscribeDesktopUpdate,
} from "@/lib/desktopUpdate";
import { checkForUpdate, desktopUpdateChannel, openDesktopRelease, type UpdateCheckOutcome } from "@/lib/updateCheck";

/** A check that has not answered by then shows the check error. */
export const CHECK_TIMEOUT_MS = 10_000;

export type DesktopUpdateView =
  | { readonly kind: "ready"; readonly version: string; readonly recordingBlocked: boolean }
  | { readonly kind: "downloading"; readonly version: string; readonly downloadedBytes: number; readonly totalBytes: number | null }
  | { readonly kind: "installing"; readonly version: string }
  | { readonly kind: "checking" }
  | { readonly kind: "up-to-date"; readonly currentVersion?: string }
  | {
      readonly kind: "available";
      readonly version: string;
      readonly tag: string;
      readonly currentVersion?: string;
      readonly canAutoUpdate?: boolean;
    }
  | { readonly kind: "install-error"; readonly version: string; readonly tag: string }
  | { readonly kind: "check-error" }
  | { readonly kind: "open-error"; readonly tag: string };

/** What the check's answer shows. Only a desktop release can be downloaded from here. */
export function viewForOutcome(outcome: UpdateCheckOutcome): DesktopUpdateView {
  if (outcome.status === "up-to-date") return { kind: "up-to-date", currentVersion: outcome.currentVersion };
  if (outcome.status === "available" && outcome.source === "desktop") {
    return {
      kind: "available",
      version: outcome.version,
      tag: outcome.tag,
      currentVersion: outcome.currentVersion,
      canAutoUpdate: outcome.canAutoUpdate === true,
    };
  }
  return { kind: "check-error" };
}

export function upToDateMessage(currentVersion?: string): string {
  if (!currentVersion) return "No newer Mac release was found.";
  return desktopUpdateChannel(currentVersion) === "beta"
    ? `TinyCloud One v${currentVersion} is up to date on the beta channel.`
    : `TinyCloud One v${currentVersion} is up to date on the stable channel. This check excludes beta releases.`;
}

export function updateAvailableMessage(version: string, currentVersion?: string, canAutoUpdate = false): string {
  if (canAutoUpdate) {
    return currentVersion
      ? `TinyCloud One v${version} is available (you're on v${currentVersion}). Download and restart to install it in the app.`
      : `TinyCloud One v${version} is available. Download and restart to install it in the app.`;
  }
  return currentVersion
    ? `TinyCloud One v${version} is available (you're on v${currentVersion}). Opens the download page in your browser.`
    : `TinyCloud One v${version} is available. Opens the download page in your browser.`;
}

const RETRY_MESSAGE = "Check your internet connection and try again.";

export interface DesktopUpdateDialogViewProps {
  open: boolean;
  view: DesktopUpdateView;
  /** The download page or install is starting: action buttons wait for it. */
  opening?: boolean;
  onClose: () => void;
  onDownload: (tag: string) => void;
  onInstall?: () => void;
  onRetryCheck: () => void;
}

/** The dialog for one view; no checking or opening of its own. */
export function DesktopUpdateDialogView({
  open,
  view,
  opening = false,
  onClose,
  onDownload,
  onInstall,
  onRetryCheck,
}: DesktopUpdateDialogViewProps) {
  let title: string;
  let body: ReactNode;
  let actions: ReactNode;
  switch (view.kind) {
    case "ready":
      if (view.recordingBlocked) {
        title = "Update ready";
        body = `TinyCloud One v${view.version} has downloaded. Finish your recording to restart and install it.`;
        actions = <Button type="button" onClick={onClose}>OK</Button>;
      } else {
        title = "Ready to update";
        body = `TinyCloud One v${view.version} has downloaded. Restart the app to install it.`;
        actions = (
          <>
            <Button type="button" variant="outline" onClick={onClose}>Later</Button>
            <Button type="button" disabled={opening} onClick={onInstall}>Restart to update</Button>
          </>
        );
      }
      break;
    case "downloading": {
      const pct = formatDownloadProgress(view.downloadedBytes, view.totalBytes);
      title = "Downloading update…";
      body = (
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-4 shrink-0 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground motion-reduce:animate-none"
          />
          {pct
            ? `Downloading TinyCloud One v${view.version} (${pct})…`
            : `Downloading TinyCloud One v${view.version}…`}
        </span>
      );
      actions = <Button type="button" variant="outline" onClick={onClose}>Hide</Button>;
      break;
    }
    case "installing":
      title = "Installing update…";
      body = (
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-4 shrink-0 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground motion-reduce:animate-none"
          />
          Installing TinyCloud One v{view.version} and restarting…
        </span>
      );
      actions = null;
      break;
    case "checking":
      title = "Checking for updates…";
      body = (
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-4 shrink-0 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground motion-reduce:animate-none"
          />
          Checking for a newer version of TinyCloud One.
        </span>
      );
      actions = <Button type="button" variant="outline" onClick={onClose}>Close</Button>;
      break;
    case "up-to-date":
      title = "You're up to date";
      body = upToDateMessage(view.currentVersion);
      actions = <Button type="button" onClick={onClose}>OK</Button>;
      break;
    case "available":
      title = "Update available";
      body = updateAvailableMessage(view.version, view.currentVersion, view.canAutoUpdate);
      actions = view.canAutoUpdate ? (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Not Now</Button>
          <Button type="button" disabled={opening} onClick={onInstall}>Update now</Button>
        </>
      ) : (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Not Now</Button>
          <Button type="button" disabled={opening} onClick={() => onDownload(view.tag)}>Open download page</Button>
        </>
      );
      break;
    case "install-error":
      title = "Couldn't install update";
      body = `TinyCloud One v${view.version} could not be installed in the app. Try again or download it from your browser.`;
      actions = (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Close</Button>
          <Button type="button" variant="outline" disabled={opening} onClick={() => onDownload(view.tag)}>Open download page</Button>
          <Button type="button" disabled={opening} onClick={onInstall}>Try Again</Button>
        </>
      );
      break;
    case "check-error":
      title = "Couldn't check for updates";
      body = RETRY_MESSAGE;
      actions = (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Close</Button>
          <Button type="button" onClick={onRetryCheck}>Try Again</Button>
        </>
      );
      break;
    case "open-error":
      title = "Couldn't open the download page";
      body = RETRY_MESSAGE;
      actions = (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Close</Button>
          <Button type="button" disabled={opening} onClick={() => onDownload(view.tag)}>Try Again</Button>
        </>
      );
      break;
  }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && view.kind !== "installing") onClose(); }}>
      <DialogContent className="max-w-sm gap-5 rounded-xl" hideCloseButton data-testid="desktop-update-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        {actions && <DialogFooter>{actions}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}

export interface DesktopUpdateDialogProps {
  open: boolean;
  /** Raised for each Check for Updates…: each new value checks again (the dialog stays the one on screen). */
  checkSeq: number;
  onOpenChange: (open: boolean) => void;
}

/** The menu's update check: checks each time it opens or `checkSeq` rises. */
export function DesktopUpdateDialog({ open, checkSeq, onOpenChange }: DesktopUpdateDialogProps) {
  // The menu can reopen a verified download dismissed on the toast, even offline.
  // Native code tracks recording state and re-checks immediately before install.
  const desktopState = useSyncExternalStore(
    subscribeDesktopUpdate,
    getDesktopUpdateState,
    getDesktopUpdateState,
  );
  const [view, setView] = useState<DesktopUpdateView>({ kind: "checking" });
  const [opening, setOpening] = useState(false);
  const [installError, setInstallError] = useState<{ readonly version: string; readonly tag: string } | null>(null);
  // Only the latest check's (or download's) answer is shown; closing drops any still on the way.
  const requestRef = useRef(0);
  const timeoutRef = useRef<number | null>(null);
  const checkedSeqRef = useRef<number | null>(null);

  const clearCheckTimer = useCallback(() => {
    if (timeoutRef.current !== null) {
      if (typeof window !== "undefined") window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const runCheck = useCallback(() => {
    const request = ++requestRef.current;
    clearCheckTimer();
    setOpening(false);
    setInstallError(null);
    setView({ kind: "checking" });
    const timedCheck = new Promise<UpdateCheckOutcome>((resolve) => {
      const timer = window.setTimeout(() => {
        if (timeoutRef.current === timer) timeoutRef.current = null;
        resolve({ status: "error" });
      }, CHECK_TIMEOUT_MS);
      timeoutRef.current = timer;
      checkForUpdate("tauri").then(
        (outcome) => {
          window.clearTimeout(timer);
          if (timeoutRef.current === timer) timeoutRef.current = null;
          resolve(outcome);
        },
        () => {
          window.clearTimeout(timer);
          if (timeoutRef.current === timer) timeoutRef.current = null;
          resolve({ status: "error" });
        },
      );
    });
    void timedCheck.then((outcome) => {
      if (requestRef.current === request) setView(viewForOutcome(outcome));
    });
  }, [clearCheckTimer]);

  const livePhase = desktopState.phase === "ready" || desktopState.phase === "downloading" || desktopState.phase === "installing";

  useEffect(() => {
    if (!open) {
      checkedSeqRef.current = null;
      requestRef.current += 1;
      clearCheckTimer();
      return;
    }
    if (livePhase) {
      checkedSeqRef.current = checkSeq;
      clearCheckTimer();
      return;
    }
    if (checkedSeqRef.current === checkSeq) {
      return;
    }
    checkedSeqRef.current = checkSeq;
    runCheck();
  }, [open, livePhase, checkSeq, runCheck, clearCheckTimer]);

  useEffect(() => {
    return () => {
      requestRef.current += 1;
      clearCheckTimer();
    };
  }, [clearCheckTimer]);

  useEffect(() => {
    if (!open) setInstallError(null);
  }, [open]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  const download = useCallback((tag: string) => {
    const request = ++requestRef.current;
    clearCheckTimer();
    setInstallError(null);
    setOpening(true);
    openDesktopRelease(tag).then(
      () => {
        if (requestRef.current !== request) return;
        setOpening(false);
        onOpenChange(false);
      },
      () => {
        if (requestRef.current !== request) return;
        setOpening(false);
        setView({ kind: "open-error", tag });
      },
    );
  }, [clearCheckTimer, onOpenChange]);

  const install = useCallback(() => {
    const targetVersion = desktopState.phase === "ready"
      ? desktopState.version
      : view.kind === "available"
        ? view.version
        : installError?.version;
    if (!targetVersion) return;
    const tag = `exo-desktop@${targetVersion}`;
    const request = ++requestRef.current;
    clearCheckTimer();
    setInstallError(null);
    setOpening(true);
    void installDesktopUpdate().then((result) => {
      if (requestRef.current !== request) return;
      setOpening(false);
      if (result === "recording_in_progress") {
        setView({ kind: "ready", version: targetVersion, recordingBlocked: true });
        return;
      }
      if (result === "no_update") {
        setView({ kind: "up-to-date" });
        return;
      }
      if (result === "error") {
        setInstallError({ version: targetVersion, tag });
      }
    });
  }, [clearCheckTimer, desktopState, installError, view]);

  let shownView: DesktopUpdateView = view;
  if (installError) {
    shownView = { kind: "install-error", version: installError.version, tag: installError.tag };
  } else if (desktopState.phase === "installing") {
    shownView = { kind: "installing", version: desktopState.version };
  } else if (desktopState.phase === "downloading") {
    shownView = {
      kind: "downloading",
      version: desktopState.version,
      downloadedBytes: desktopState.downloadedBytes,
      totalBytes: desktopState.totalBytes,
    };
  } else if (desktopState.phase === "ready") {
    shownView = {
      kind: "ready",
      version: desktopState.version,
      recordingBlocked: desktopState.recordingBlocked,
    };
  }

  return (
    <DesktopUpdateDialogView
      open={open}
      view={shownView}
      opening={opening}
      onClose={close}
      onDownload={download}
      onInstall={install}
      onRetryCheck={runCheck}
    />
  );
}
