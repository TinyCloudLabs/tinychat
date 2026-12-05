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
  /** The erase is not confirmed complete: only a retry is offered, OpenKey is not. */
  | { phase: "blocked"; message: string }
  /** The erase is complete. OpenKey opens from the owner's tap, so a blocked tab never hides that it worked. */
  | { phase: "done"; unconfirmed: string | null };

/**
 * The erase flow behind the account erase switch, shown by the Delete OpenKey account row in its place. The owner confirms first. Then, in the owner's own session, the Fireflies import permissions
 * the server lists are revoked at the node. Then the server erases everything it holds for the account. When the server
 * answers that the erase is complete the card says so and offers OpenKey's deletion page, opened by the owner's tap; any
 * other answer offers a retry and nothing else.
 */
export function EraseAccountButton(props: {
  backendUrl: string;
  sessionStore: SessionStore;
  /** Injectable for tests. */
  erase?: AccountEraseClient;
  /** The owner's TinyCloud client, to revoke the import permissions at the node. */
  tcw?: Pick<TinyCloudWeb, "revokeDelegation">;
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
    const result = await eraser.erase();
    if (result.status !== "complete") {
      setState({ phase: "blocked", message: eraseFailureMessage(result) });
      return;
    }
    setState({ phase: "done", unconfirmed: revoked.current?.unconfirmed ? IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE : null });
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

  if (state.phase === "done") {
    return (
      <div>
        <p className="text-xs" role="status">{ERASE_DONE}</p>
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
