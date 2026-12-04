import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { RegistryPublishClient } from "@/lib/registryConsent/adapter";
import { FINISH_SETUP_NOTICE_COPY } from "@/lib/registryConsent/copy";
import { registryDismissedStore, type DismissedStore } from "@/lib/registryConsent/dismissed";
import { publishRegistryRecord, runFinishSetupIntent, type RegistryPublishEnv } from "@/lib/registryConsent/intent";
import { setupPendingStore, type SetupPendingStore } from "@/lib/registryConsent/setupPending";

export const FINISH_SETUP_PUBLISH_FAILED = "Couldn't publish your storage settings. Try again.";

/**
 * What a finish-setup link says before anything is signed (TC-3547). A link opened without the Home card shows this
 * first; Publish asks the SDK and Cancel (the button, Escape or a tap outside) closes it with no SDK call and nothing
 * written. The words are the card's, from lib/registryConsent/copy.ts.
 */
export function FinishSetupNotice({
  open,
  onPublish,
  onCancel,
  busy = false,
  error = null,
}: {
  open: boolean;
  onPublish: () => void;
  onCancel: () => void;
  busy?: boolean;
  error?: string | null;
}) {
  const copy = FINISH_SETUP_NOTICE_COPY;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <DialogContent hideCloseButton data-testid="finish-setup-notice">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.body}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{copy.cancel}</Button>
          <Button type="button" disabled={busy} onClick={onPublish}>{copy.publish}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Handles a signed-in page opened (or navigated, by the Home card) to `?finish-setup=registry`: the query is removed
 * first. From the card the SDK is asked to publish at once; from a pasted or shared link the notice shows and the SDK is
 * not asked until Publish. `ready` is true only for a signed-in client, so a link opened signed out waits for sign-in.
 * `searchKey` is the router's search string: a card tap changes it and runs this again.
 *
 * The notice belongs to the client it was opened for. It closes, and nothing is kept, when the client changes or sign-in
 * ends, so the next account never sees it and Publish never signs for a different account. The query is gone from the
 * address by then, so the next account's run finds no link.
 *
 * The SDK's `account.setup.pending` (a sign-in ended for an owner with no account record) opens this same notice through
 * `pending` (lib/registryConsent/setupPending.ts), so one dialog serves the link and the SDK's signal and a hosted owner
 * sees one prompt with one path: Publish. Both are tied to the client they were raised for, like the link's notice.
 */
export function FinishSetupLinkHost({ tcw, ready, searchKey, env = { location: window.location, history: window.history }, dismissed = registryDismissedStore, pending = setupPendingStore }: {
  tcw: RegistryPublishClient | null;
  ready: boolean;
  searchKey: string;
  env?: RegistryPublishEnv;
  dismissed?: DismissedStore;
  pending?: SetupPendingStore;
}) {
  const requested = useSyncExternalStore(pending.subscribe, pending.current);
  const [noticeFor, setNoticeFor] = useState<RegistryPublishClient | null>(null);
  const [publishingFor, setPublishingFor] = useState<RegistryPublishClient | null>(null);
  const [errorFor, setErrorFor] = useState<{ client: RegistryPublishClient; message: string } | null>(null);
  // A new client, no client, or an ended sign-in drops the notice.
  useEffect(() => () => {
    setNoticeFor(null);
    setPublishingFor(null);
    setErrorFor(null);
  }, [ready, tcw]);
  // If this account publishes from another path (such as the Home card), close any open notice for it.
  useEffect(() => {
    if (!tcw?.did) return;
    return dismissed.subscribe(() => {
      if (!dismissed.read(tcw.did!)) return;
      setNoticeFor((current) => (current === tcw ? null : current));
      setErrorFor((current) => (current?.client === tcw ? null : current));
      if (pending.current() === tcw) pending.clear();
    });
  }, [dismissed, pending, tcw]);
  useEffect(() => {
    if (!ready || !tcw) return;
    const client = tcw;
    void runFinishSetupIntent(client, env, undefined, dismissed).then(
      (outcome) => {
        if (outcome === "notice") setNoticeFor(client);
        else if (outcome === "published" || outcome === "already-current") pending.clear();
      },
      () => {
        setNoticeFor(client);
        setErrorFor({ client, message: FINISH_SETUP_PUBLISH_FAILED });
      },
    );
    // `env` is the page's own location and history; only the client, sign-in state and address decide a run.
  }, [ready, tcw, searchKey]);
  // An answer that arrives after the client changed names the old client, so it never shows for the new one.
  const open = ready && tcw !== null && (noticeFor === tcw || requested === tcw);
  const busy = open && publishingFor === tcw;
  const error = open && errorFor?.client === tcw ? errorFor.message : null;
  return (
    <FinishSetupNotice
      open={open}
      busy={busy}
      error={error}
      onCancel={() => {
        setNoticeFor(null);
        setErrorFor(null);
        pending.clear();
      }}
      onPublish={() => {
        if (!open || !tcw || busy) return;
        const client = tcw;
        setPublishingFor(client);
        setErrorFor(null);
        void publishRegistryRecord(client, env.location.origin, undefined, dismissed)
          .then(
            (outcome) => {
              if (outcome === "unavailable") {
                setNoticeFor(client);
                setErrorFor({ client, message: FINISH_SETUP_PUBLISH_FAILED });
                return;
              }
              setNoticeFor((current) => (current === client ? null : current));
              if (pending.current() === client) pending.clear();
            },
            () => {
              setNoticeFor(client);
              setErrorFor({ client, message: FINISH_SETUP_PUBLISH_FAILED });
            },
          )
          .finally(() => {
            setPublishingFor((current) => (current === client ? null : current));
          });
      }}
    />
  );
}
