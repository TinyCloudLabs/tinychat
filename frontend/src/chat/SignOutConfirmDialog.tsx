import { ShortActionSheet } from "@/components/ui/short-action-sheet";
import { sendableSignOutWorkCount, type SignOutUnsentInventory, type SignOutSaveStatus } from "@/lib/signOutInventorySummary";
import type { AppPlatform } from "@/lib/platform";
import { SIGN_OUT_WORDS as words } from "./shortWindowCopy";

export type SignOutChoice = "sign-out" | "keep" | "delete-recordings";

export interface SignOutConfirmDialogProps {
  open: boolean;
  inventory: SignOutUnsentInventory | null;
  platform: AppPlatform;
  online: boolean;
  sending: boolean;
  sendStatus: SignOutSaveStatus | null;
  error?: string | null;
  testId?: string;
  onSendFirst: () => void;
  onRetry: () => void;
  onConfirmSignOut: (choice: SignOutChoice) => void;
  onCancel: () => void;
}

export function SignOutConfirmDialog({ open, inventory, platform, online, sending, sendStatus, error,
  testId = "sign-out-confirm-dialog", onSendFirst, onRetry, onConfirmSignOut, onCancel }: SignOutConfirmDialogProps) {
  const keepLocally = platform === "web" || platform === "tauri";
  const device = platform === "tauri" ? "on this Mac" : "in this browser";
  const { feedAnswers = 0, postDrafts = 0, heldTranscripts = 0, voiceRecordings = 0 } = inventory ?? {};
  const retained = keepLocally ? voiceRecordings : 0;
  const lostRecordings = keepLocally ? 0 : voiceRecordings;
  const lost = feedAnswers + postDrafts + heldTranscripts + lostRecordings;
  const items = words.items(feedAnswers, postDrafts, lostRecordings, heldTranscripts);
  const onlyFeed = feedAnswers > 0 && lost === feedAnswers;
  const incomplete = !inventory || inventory.indeterminate;
  const saveLabel = onlyFeed ? words.send : words.save;
  const save = { label: saveLabel, run: onSendFirst };
  const retry = { label: words.retry, run: onRetry };
  const stay = { label: words.stay, run: onCancel };
  const continueChoice = retained > 0 ? "keep" : "sign-out";
  const anyway = { label: retained > 0 ? words.keepRecordings : words.anyway, run: () => onConfirmSignOut(continueChoice) };
  const lossWarning = <p>{incomplete ? words.incomplete : words.loss}</p>;
  const deleteRecordings = retained > 0 ? {
    label: lost > 0 ? words.deleteAndSignOut : words.deleteRecordings(retained),
    warning: <>{lost > 0 && lossWarning}<p>{words.recordingsLoss}</p></>,
    run: () => onConfirmSignOut("delete-recordings"),
  } : undefined;
  const sheet = { open, busy: sending, onClose: onCancel, testId };
  if (error) {
    return <ShortActionSheet {...sheet} title={words.unknownTitle}
      line={<p role="alert" className="text-[var(--red-text)]">{error}</p>} primary={retry}
      details={<><p>{words.unknownMore}</p><p>{words.upload}</p></>} />;
  }
  if (!lost && incomplete) {
    return <ShortActionSheet {...sheet} title={words.unknownTitle} primary={retry}
      danger={{ ...anyway, warning: <p>{words.unknownLine}</p> }}
      details={<><p>{words.unknownMore}</p><p>{words.upload}</p>{retained > 0 && <p>{words.retained} {words.revocation}</p>}</>} />;
  }
  if (lost) {
    const kind = items.length === 1 ? items[0]!.slice(String(lost).length + 1) : lost === 1 ? "thing" : "things";
    const failed = sendStatus === "failed";
    const line = !online ? words.offline(lost, onlyFeed) : failed ? words.failed(lost, onlyFeed) : null;
    return <ShortActionSheet {...sheet} title={words.titleForLoss(lost, kind, onlyFeed)} line={line && <p>{line}</p>}
      primary={!online || sendableSignOutWorkCount(inventory) - retained <= 0 ? stay : failed ? { ...save, label: words.retry } : save}
      danger={{ ...anyway, warning: lossWarning }} detailsAction={deleteRecordings} details={<>
        <p>{words.lossDetails(items)}</p><p>{words.upload}</p>{retained > 0 && <p>{words.retainedHere(device)} {words.retained} {words.revocation}</p>}
      </>} />;
  }
  if (retained) {
    return <ShortActionSheet {...sheet} title={words.recordingTitle(retained, device)}
      primary={{ label: words.keep, warning: <p>{words.recordingLine}</p>, run: () => onConfirmSignOut("keep") }} detailsAction={deleteRecordings}
      details={<><p>{words.retained}</p><p>{words.recordingMore(retained)}</p><p>{words.revocation}</p></>} />;
  }
  const saved = sendStatus === "saved" || sendStatus === "sent";
  return <ShortActionSheet {...sheet} title={saved ? words[sendStatus] : words.title} line={!saved && <p>{words.clean}</p>}
    primary={{ label: words.signOut, warning: saved && <p>{words.afterSave}</p>, run: () => onConfirmSignOut("sign-out") }}
    details={<p>{saved ? words.clean : words.upload}</p>} />;
}
