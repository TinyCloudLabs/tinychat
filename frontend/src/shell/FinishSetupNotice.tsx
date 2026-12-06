import { useEffect, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { readRegistryUnregistered, type OwnerMessageSigner, type RegistryPublishClient } from "@/lib/registryConsent/adapter";
import { finishSetupBannerVisible } from "@/lib/registryConsent/bannerGate";
import { FINISH_SETUP_NOTICE_COPY } from "@/lib/registryConsent/copy";
import { registryDismissedStore, type DismissedStore } from "@/lib/registryConsent/dismissed";
import { finishSetupRegistryPublishEnabled } from "@/lib/registryConsent/publishFlag";
import { hasFinishSetupRegistryIntent, publishRegistryRecord, runFinishSetupIntent, type RegistryPublishEnv } from "@/lib/registryConsent/intent";
import { registryNudgedStore, type NudgedStore } from "@/lib/registryConsent/nudged";
import { canOpenRegistrySetupLink } from "@/lib/registryConsent/setupLink";
import { appPlatform, type AppPlatform } from "@/lib/platform";
import { setupPendingStore, type SetupPendingStore } from "@/lib/registryConsent/setupPending";
import { ownerSignerFor } from "@/lib/registryConsent/ownerSigner";
import { anotherModalOpen } from "./modalOpen";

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
 * `searchKey` changes on every navigation (the router's `location.key`, see RoutedFinishSetupLinkHost), so each card tap
 * runs this again. The query is stripped from the address with a raw history.replaceState the router does not see, so
 * the router's own search string stays "?finish-setup=registry" and could not tell a second tap from the first.
 *
 * The notice belongs to the client it was opened for. It closes, and nothing is kept, when the client changes or sign-in
 * ends, so the next account never sees it and Publish never signs for a different account. The query is gone from the
 * address by then, so the next account's run finds no link.
 *
 * The SDK's `account.setup.pending` (a sign-in ended for an owner with no account record) opens this same notice through
 * `pending` (lib/registryConsent/setupPending.ts), so one dialog serves the link and the SDK's signal and a hosted owner
 * sees one prompt with one path: Publish. Both are tied to the client they were raised for, like the link's notice.
 *
 * Once per owner per device (nudged.ts), a signed-in web owner the registry does not know, and who has not published from
 * this device (the Home card's gate), sees the same notice without a link. The flag is written when the notice shows, so
 * Cancel and a reload do not ask again. A finish-setup link counts as that one ask: it writes the flag too, so the notice
 * never opens twice. Phones and the desktop app keep only the card. The prompt waits for every other modal to close (the
 * App's own dialogs through `blocked`, any other dialog through modalOpen.ts) and is flagged only when it opens.
 */
export function FinishSetupLinkHost({
  tcw, ready, searchKey, env = { location: window.location, history: window.history }, dismissed = registryDismissedStore,
  pending = setupPendingStore, nudged = registryNudgedStore, unregistered = readRegistryUnregistered, platform = appPlatform(),
  blocked = false, ownerSigner = ownerSignerFor,
}: {
  tcw: RegistryPublishClient | null;
  ready: boolean;
  searchKey: string;
  env?: RegistryPublishEnv;
  dismissed?: DismissedStore;
  pending?: SetupPendingStore;
  nudged?: NudgedStore;
  /** The registry's verdict for the owner: true only for "unregistered" and not offline. */
  unregistered?: (tcw: RegistryPublishClient) => Promise<boolean>;
  platform?: AppPlatform;
  /** True while one of the App's own dialogs is open (modalOpen.ts appDialogOpen): the one-time prompt waits. */
  blocked?: boolean;
  /**
   * The signer for the record's one message, or undefined when the client's own wallet signs. A restored session's wallet
   * cannot sign (ownerSigner.ts). Asked at the owner's tap, and it prompts only when the SDK asks for the signature.
   */
  ownerSigner?: (client: RegistryPublishClient) => OwnerMessageSigner | undefined;
}) {
  const requested = useSyncExternalStore(pending.subscribe, pending.current);
  const [noticeFor, setNoticeFor] = useState<RegistryPublishClient | null>(null);
  const [publishingFor, setPublishingFor] = useState<RegistryPublishClient | null>(null);
  const [errorFor, setErrorFor] = useState<{ client: RegistryPublishClient; message: string } | null>(null);
  // The client whose one-time prompt is due and waiting for no other modal to be open.
  const [due, setDue] = useState<RegistryPublishClient | null>(null);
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
    // A finish-setup link is this owner's one ask, whether it publishes at once (card) or shows the notice (pasted link).
    if (client.did && finishSetupRegistryPublishEnabled() && hasFinishSetupRegistryIntent(env.location.search)) nudged.write(client.did);
    void runFinishSetupIntent(client, env, undefined, dismissed, undefined, ownerSigner(client)).then(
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
  // Declared after the link effect, so a link's flag is written before this reads it. Runs per client, not per address.
  useEffect(() => {
    const subject = tcw?.did;
    if (!ready || !tcw || !subject || platform !== "web" || nudged.read(subject)) return;
    let alive = true;
    void finishSetupBannerVisible(tcw, unregistered, () => canOpenRegistrySetupLink(platform), dismissed).then((visible) => {
      if (alive && visible) setDue(tcw);
    }, () => {});
    return () => { alive = false; setDue(null); };
    // The verdict lookup and the stores are the page's own; only the client and sign-in state decide a run.
  }, [ready, tcw]);
  // Show the due prompt at the first moment no other modal is open: the App's own dialogs (`blocked`) or any dialog in the
  // page (anotherModalOpen). The flag is written here, when the notice actually opens, never while it waits; a reload
  // before then asks again. The page is watched only while a prompt waits.
  useEffect(() => {
    const subject = due?.did;
    if (!due || !subject || blocked) return;
    const showIfClear = () => {
      if (anotherModalOpen()) return false;
      setDue(null);
      if (nudged.read(subject) || dismissed.read(subject)) return true;
      nudged.write(subject);
      setNoticeFor(due);
      return true;
    };
    if (showIfClear()) return;
    const watch = new MutationObserver(() => { if (showIfClear()) watch.disconnect(); });
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state", "role"] });
    return () => watch.disconnect();
  }, [due, blocked]);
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
        void publishRegistryRecord(client, env.location.origin, undefined, dismissed, ownerSigner(client))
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

/**
 * The host App mounts: keyed on the router's `location.key`, which every navigation changes. A second card tap after a
 * refused or unavailable answer is a new navigation to the same query, so it runs the link again.
 */
export function RoutedFinishSetupLinkHost(props: Omit<Parameters<typeof FinishSetupLinkHost>[0], "searchKey">) {
  return <FinishSetupLinkHost {...props} searchKey={useLocation().key} />;
}
