import { Button } from "@/components/ui/button";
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
  onOpenRecorder: () => void;
  onDiscardAndSignOut: () => void;
  onCancel: () => void;
}

export function ActiveRecordingSignOutDialog({
  open,
  busy,
  onOpenRecorder,
  onDiscardAndSignOut,
  onCancel,
}: ActiveRecordingSignOutDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <DialogContent
        hideCloseButton
        data-testid="active-recording-signout"
        className="w-[calc(100%-2rem)] max-w-sm gap-5 p-6"
      >
        <DialogHeader className="gap-2 text-left">
          <DialogTitle>Recording in progress</DialogTitle>
          <DialogDescription>
            Signing out now will discard your active recording. Stop and save it first, or discard it and sign out.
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
            disabled={busy}
            className="min-h-11 w-full"
            onClick={onCancel}
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
