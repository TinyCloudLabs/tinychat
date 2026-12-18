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
import { getDesktopUpdate, restartToUpdate, subscribeDesktopUpdate } from "@/lib/desktopUpdate";
import { checkForUpdate, desktopUpdateChannel, openDesktopRelease, type UpdateCheckOutcome } from "@/lib/updateCheck";

/** A check that has not answered by then shows the check error. */
export const CHECK_TIMEOUT_MS = 10_000;

export type DesktopUpdateView =
  | { readonly kind: "ready"; readonly version: string; readonly restart: () => void }
  | { readonly kind: "checking" }
  | { readonly kind: "up-to-date"; readonly currentVersion?: string }
  | { readonly kind: "available"; readonly version: string; readonly tag: string; readonly currentVersion?: string }
  | { readonly kind: "check-error" }
  | { readonly kind: "open-error"; readonly tag: string };

/** What the check's answer shows. Only a desktop release can be downloaded from here. */
export function viewForOutcome(outcome: UpdateCheckOutcome): DesktopUpdateView {
  if (outcome.status === "up-to-date") return { kind: "up-to-date", currentVersion: outcome.currentVersion };
  if (outcome.status === "available" && outcome.source === "desktop") {
    return { kind: "available", version: outcome.version, tag: outcome.tag, currentVersion: outcome.currentVersion };
  }
  return { kind: "check-error" };
}

export function upToDateMessage(currentVersion?: string): string {
  if (!currentVersion) return "No newer Mac release was found.";
  return desktopUpdateChannel(currentVersion) === "beta"
    ? `TinyCloud One v${currentVersion} is up to date on the beta channel.`
    : `TinyCloud One v${currentVersion} is up to date on the stable channel. This check excludes beta releases.`;
}

export function updateAvailableMessage(version: string, currentVersion?: string): string {
  return currentVersion
    ? `TinyCloud One v${version} is available (you're on v${currentVersion}). Opens the download page in your browser.`
    : `TinyCloud One v${version} is available. Opens the download page in your browser.`;
}

const RETRY_MESSAGE = "Check your internet connection and try again.";

export interface DesktopUpdateDialogViewProps {
  open: boolean;
  view: DesktopUpdateView;
  /** The download page is opening: Open download page and Try Again wait for it. */
  opening?: boolean;
  onClose: () => void;
  onDownload: (tag: string) => void;
  onRetryCheck: () => void;
}

/** The dialog for one view; no checking or opening of its own. */
export function DesktopUpdateDialogView({ open, view, opening = false, onClose, onDownload, onRetryCheck }: DesktopUpdateDialogViewProps) {
  let title: string;
  let body: ReactNode;
  let actions: ReactNode;
  switch (view.kind) {
    case "ready":
      title = "Ready to update";
      body = `TinyCloud One v${view.version} has downloaded. Restart the app to install it.`;
      actions = (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Later</Button>
          <Button type="button" onClick={view.restart}>Restart to update</Button>
        </>
      );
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
      body = updateAvailableMessage(view.version, view.currentVersion);
      actions = (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Not Now</Button>
          <Button type="button" disabled={opening} onClick={() => onDownload(view.tag)}>Open download page</Button>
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
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-sm gap-5 rounded-xl" hideCloseButton data-testid="desktop-update-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>{actions}</DialogFooter>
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
  // The menu can reopen an offer dismissed on the toast. Native code withdraws
  // the offer when recording starts and checks again immediately before install.
  const offer = useSyncExternalStore(subscribeDesktopUpdate, getDesktopUpdate, getDesktopUpdate);
  const [view, setView] = useState<DesktopUpdateView>({ kind: "checking" });
  const [opening, setOpening] = useState(false);
  // Only the latest check's (or download's) answer is shown; closing drops any still on the way.
  const requestRef = useRef(0);
  const timeoutRef = useRef<number | null>(null);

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

  useEffect(() => {
    if (!open || offer) {
      requestRef.current += 1;
      clearCheckTimer();
      return;
    }
    runCheck();
    return () => {
      requestRef.current += 1;
      clearCheckTimer();
    };
  }, [open, offer, checkSeq, runCheck, clearCheckTimer]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  const download = useCallback((tag: string) => {
    const request = ++requestRef.current;
    clearCheckTimer();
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

  const restart = () => {
    if (!offer || getDesktopUpdate()?.version !== offer.version) return;
    close();
    void restartToUpdate();
  };

  return (
    <DesktopUpdateDialogView open={open} view={offer ? { kind: "ready", version: offer.version, restart } : view} opening={opening} onClose={close} onDownload={download}
      onRetryCheck={runCheck} />
  );
}
