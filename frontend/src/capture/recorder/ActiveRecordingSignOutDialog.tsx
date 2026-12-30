import { Button } from "@/components/ui/button";
import { SIGN_OUT_CHECK_SLOW } from "@/lib/signOutInventorySummary";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface ActiveRecordingSignOutDialogProps {
  open: boolean;
  busy: boolean;
  checking?: "checking" | "slow" | null;
  onOpenRecorder: () => void;
  onDiscardAndSignOut: () => void;
  onCancel: () => void;
}

export function ActiveRecordingSignOutDialog({
  open,
  busy,
  checking,
  onOpenRecorder,
  onDiscardAndSignOut,
  onCancel,
}: ActiveRecordingSignOutDialogProps) {
  const canCancel = !busy || Boolean(checking);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && canCancel) onCancel();
      }}
    >
      <DialogContent
        hideCloseButton
        data-testid="active-recording-signout"
        className="w-[calc(100%-2rem)] max-w-sm gap-5 p-6"
      >
        <DialogHeader className="gap-2 text-left">
          <DialogTitle>Recording in progress</DialogTitle>
          <DialogDescription aria-live="polite">
            {checking === "slow" ? SIGN_OUT_CHECK_SLOW : checking ? "Checking voice recordings…" :
              "Signing out now will discard your active recording. Stop and save it first, or discard it and sign out."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-col gap-2 sm:flex-col sm:space-x-0">
          <Button
            type="button"
            disabled={busy}
            className="min-h-11 w-full"
            onClick={onOpenRecorder}
          >
            Open recorder
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            className="min-h-11 w-full"
            onClick={onDiscardAndSignOut}
          >
            Discard &amp; sign out
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={!canCancel}
            className="min-h-11 w-full"
            onClick={onCancel}
          >
            {checking === "slow" ? "Stay signed in" : "Cancel"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
