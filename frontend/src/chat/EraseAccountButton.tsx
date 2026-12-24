import { useMemo, useRef, useState } from "react";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { RefreshCwIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE,
  revokeImportGrants,
  webhookFailureMessage,
} from "@/lib/connectors/connectorLifecycle";
import { createFirefliesImportGrantsTeardown } from "@/lib/connectors/firefliesImportGrantsApi";
import { createAccountEraseClient, type AccountEraseClient, type AccountEraseResult } from "@/lib/accountEraseApi";
import { openOpenKeyAccountDeletion } from "@/lib/openOpenKeyAccountDeletion";
import { disconnectVoiceprints } from "@/lib/speakerNaming/voiceprintSession";
import { clearOwnerRegistryRecord, registryClearRetryable, registryClearSupported, type RegistryClearClient } from "@/lib/registryConsent/clear";

export const ERASE_ROW = "Delete OpenKey account";
/** Under the row only while it is idle: the confirm, working and error states say their own piece. */
export const ERASE_ROW_NOTE = "Permanently deletes your OpenKey account and destroys its keys. You'll confirm on openkey.so.";
/** Shown before anything is sent. The erase does not wait for the OpenKey deletion. */
export const ERASE_NOTICE = "This erases your TinyCloud One data now. Then OpenKey opens so you can delete your OpenKey account.";
export const ERASE_ACKNOWLEDGE = "I understand this can’t be undone.";
export const ERASE_CONFIRM = "Erase and continue to OpenKey";
export const ERASE_DONE = "Your TinyCloud One data is erased.";
export const ERASE_CONTINUE = "Continue to OpenKey";
export const ERASE_CANCEL = "Cancel";
export const ERASE_WORKING = "Erasing your TinyCloud One data…";
export const ERASE_FAILED = "We couldn’t finish erasing your TinyCloud One data. Try again in a moment.";
export const ERASE_PENDING = "Erasing your TinyCloud One data is in progress. Try again in a moment to check that it finished.";
export const ERASE_SIGNED_OUT = "Your session ended. Sign in, then try again.";
export const OWNER_STEP_FAILED = "We couldn’t check which Fireflies import permissions our server holds. Nothing was erased.";
/** The done sentence when the public record was not emptied (skipped, failed with no retry, the phone app, a v1 record). Replaces ERASE_DONE. */
export const ERASE_DONE_RECORD_STAYS = "Your TinyCloud One data is erased, but your public record couldn’t be emptied.";
/** The step after the erase completes: the text above it, the label of its first button and its skip label. Its other button is "Try again" (after a failed try). */
export const ERASE_RECORD_STEP = "Your TinyCloud One data is erased. Your public record names the server that held your account. Empty it before you continue to OpenKey: once your OpenKey account is deleted, it can’t be emptied.";
export const ERASE_RECORD_FINISH = "Empty public record";
export const ERASE_RECORD_SKIP = "Skip";
/** Shown instead of ERASE_WORKING while the public record is being emptied. */
export const ERASE_RECORD_EMPTYING = "Emptying your public record…";

/** What the owner is told for an erase that is not confirmed complete. */
export function eraseFailureMessage(result: Exclude<AccountEraseResult, { status: "complete" }>): string {
  if (result.status === "pending") return ERASE_PENDING;
  if (result.status === "unauthenticated") return ERASE_SIGNED_OUT;
  return ERASE_FAILED;
}

type State =
  | { phase: "idle" }
  | { phase: "confirm" }
  | { phase: "working" }
  /** The erase is complete and the public record is being emptied. */
  | { phase: "emptying" }
  /** The erase is not confirmed complete: only a retry is offered, OpenKey is not. Nothing has touched the public record. */
  | { phase: "blocked"; message: string }
  /** The erase is complete and the public record is not emptied yet: finish the step (`failed`: it was tried and a retry may work), or skip it. */
  | { phase: "record"; unconfirmed: string | null; failed: boolean }
  /** The erase is complete. OpenKey opens from the owner's tap, so a blocked tab never hides that it worked. */
  | { phase: "done"; unconfirmed: string | null; recordStays: boolean };

/**
 * The erase flow behind the account erase switch, shown by the Delete OpenKey account row in its place. The owner confirms first. Then the Fireflies import permissions
 * the server lists are revoked at the node. Then the server erases everything it holds for the account. When the server
 * answers that the erase is complete, an SDK with the clear offers one more step, from the owner's tap: emptying the public
 * registry record, ahead of OpenKey's deletion, which destroys the key. It can be retried or skipped. A step that fails with no
 * retry to offer (the phone app, a v1 record the SDK does not touch) or is skipped ends in the done text that says the record
 * could not be emptied. An SDK without the clear has no step and the done text is the plain one. The done card offers
 * OpenKey's deletion page, opened by the owner's tap; any other answer from the server offers a retry and nothing else.
 */
export function EraseAccountButton(props: {
  backendUrl: string;
  sessionStore: SessionStore;
  /** Injectable for tests. */
  erase?: AccountEraseClient;
  /** The owner's TinyCloud client, to revoke the import permissions at the node. */
  tcw?: Pick<TinyCloudWeb, "revokeDelegation"> & RegistryClearClient;
  openDeletionPage?: () => Promise<void>;
}) {
  const { backendUrl, sessionStore } = props;
  const open = props.openDeletionPage ?? openOpenKeyAccountDeletion;
  const eraser = useMemo(
    () => props.erase ?? createAccountEraseClient(backendUrl, { sessionStore }),
    [props.erase, backendUrl, sessionStore],
  );
  // The import permissions are taken from the server's list and revoked at the node before the server erases its own
  // copy. Without the owner's TinyCloud client only the server's copy can be removed.
  const importTeardown = useMemo(
    () => (props.tcw ? createFirefliesImportGrantsTeardown(props.tcw, backendUrl, sessionStore) : undefined),
    [props.tcw, backendUrl, sessionStore],
  );
  const [state, setState] = useState<State>({ phase: "idle" });
  const [acknowledged, setAcknowledged] = useState(false);
  // Once the permissions have been revoked, a retry of the erase does not revoke them again.
  const revoked = useRef<{ unconfirmed: boolean } | null>(null);
  // The public registry record is emptied only once the server reports the erase complete, ahead of OpenKey's deletion page (which
  // destroys the key). Emptied ahead of the erase, an erase that failed or was abandoned would leave a live account whose record
  // names no node, which the registry routes nowhere and the app cannot repair. The clear signs with the owner's own client and
  // OpenKey, not the server session the erase ends, so it can follow the erase. It runs from the owner's tap (the step below) so
  // the signature prompt has a user activation.
  const emptyRecord = async (unconfirmed: string | null) => {
    setState({ phase: "emptying" });
    const cleared = await clearOwnerRegistryRecord(props.tcw ?? {});
    if (cleared.status === "ok") {
      setState({ phase: "done", unconfirmed, recordStays: false });
    } else if (cleared.status === "failed" && cleared.reason === "declined") {
      // The owner closed OpenKey's approval: the step is offered again as it was, not as a failure.
      setState({ phase: "record", unconfirmed, failed: false });
    } else if (registryClearRetryable(cleared)) {
      setState({ phase: "record", unconfirmed, failed: true });
    } else {
      setState({ phase: "done", unconfirmed, recordStays: true });
    }
  };

  const run = async () => {
    setState({ phase: "working" });
    if (revoked.current === null) {
      let unconfirmed = false;
      if (importTeardown) {
        const listed = await importTeardown.listGrantCids();
        if (listed.status !== "ok" && listed.status !== "feature-dark") {
          setState({ phase: "blocked", message: `${webhookFailureMessage(listed)} ${OWNER_STEP_FAILED}` });
          return;
        }
        const cids = listed.status === "ok" ? listed.value : [];
        if (cids.length > 0) unconfirmed = await revokeImportGrants(importTeardown, cids);
      }
      revoked.current = { unconfirmed };
    }
    await disconnectVoiceprints();
    const result = await eraser.erase();
    if (result.status !== "complete") {
      setState({ phase: "blocked", message: eraseFailureMessage(result) });
      return;
    }
    const unconfirmed = revoked.current?.unconfirmed ? IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE : null;
    // An SDK without the clear (or no owner client) has no step to offer: the done text is the plain one and the record is not
    // touched. The SDK pin that carries the clear makes that branch dead.
    if (registryClearSupported(props.tcw)) setState({ phase: "record", unconfirmed, failed: false });
    else setState({ phase: "done", unconfirmed, recordStays: false });
  };

  if (state.phase === "idle") {
    return (
      <div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => { setAcknowledged(false); setState({ phase: "confirm" }); }}
          className="h-auto min-h-[var(--tc-control-height-sm)] max-w-full gap-1.5 whitespace-normal py-1.5 text-left text-destructive"
        >
          <Trash2Icon className="size-4" />
          <span>{ERASE_ROW}</span>
        </Button>
        <p className="mt-2 text-xs text-muted-foreground">{ERASE_ROW_NOTE}</p>
      </div>
    );
  }

  if (state.phase === "confirm") {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-xs text-destructive">{ERASE_NOTICE}</p>
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} className="mt-0.5" />
          <span>{ERASE_ACKNOWLEDGE}</span>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="destructive" size="sm" disabled={!acknowledged} onClick={() => void run()}>
            {ERASE_CONFIRM}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setState({ phase: "idle" })}>
            {ERASE_CANCEL}
          </Button>
        </div>
      </div>
    );
  }

  if (state.phase === "working") {
    return <p className="text-xs text-muted-foreground" role="status">{ERASE_WORKING}</p>;
  }

  if (state.phase === "emptying") {
    return <p className="text-xs text-muted-foreground" role="status">{ERASE_RECORD_EMPTYING}</p>;
  }

  if (state.phase === "record") {
    return (
      <div>
        {state.failed
          ? <p className="text-xs" role="alert">{ERASE_DONE_RECORD_STAYS}</p>
          : <p className="text-xs" role="status">{ERASE_RECORD_STEP}</p>}
        {state.unconfirmed && <p className="mt-1 text-xs text-muted-foreground">{state.unconfirmed}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {state.failed
            ? (
              <Button variant="outline" size="sm" onClick={() => void emptyRecord(state.unconfirmed)}>
                <RefreshCwIcon className="size-4" />
                Try again
              </Button>
            )
            : <Button size="sm" onClick={() => void emptyRecord(state.unconfirmed)}>{ERASE_RECORD_FINISH}</Button>}
          <Button variant="ghost" size="sm" onClick={() => setState({ phase: "done", unconfirmed: state.unconfirmed, recordStays: true })}>
            {ERASE_RECORD_SKIP}
          </Button>
        </div>
      </div>
    );
  }

  if (state.phase === "done") {
    return (
      <div>
        <p className="text-xs" role="status">{state.recordStays ? ERASE_DONE_RECORD_STAYS : ERASE_DONE}</p>
        {state.unconfirmed && <p className="mt-1 text-xs text-muted-foreground">{state.unconfirmed}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => void open()}>{ERASE_CONTINUE}</Button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <p className="mb-2 text-xs text-destructive" role="alert">{state.message}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => void run()}>
          <RefreshCwIcon className="size-4" />
          Try again
        </Button>
      </div>
    </div>
  );
}
