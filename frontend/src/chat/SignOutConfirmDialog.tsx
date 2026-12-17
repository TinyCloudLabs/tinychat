import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { formatUnsentSummary, type SignOutUnsentInventory } from "@/lib/signOutUnsentInventory";

export interface SignOutConfirmDialogProps {
  open: boolean;
  inventory: SignOutUnsentInventory | null;
  loading: boolean;
  online: boolean;
  sending: boolean;
  sendStatus: string | null;
  onSendFirst: () => void;
  onConfirmSignOut: () => void;
  onCancel: () => void;
}

export function SignOutConfirmDialog({
  open,
  inventory,
  loading,
  online,
  sending,
  sendStatus,
  onSendFirst,
  onConfirmSignOut,
  onCancel,
}: SignOutConfirmDialogProps) {
  const total = inventory?.total ?? 0;
  const hasUnsent = total > 0;
  const busy = loading || sending;

  const title = loading
    ? "Checking unsent work…"
    : hasUnsent
      ? `You have ${total} unsent ${total === 1 ? "item" : "items"}`
      : "Sign out?";

  const description = loading
    ? "Checking this device for unsent Feed answers, drafts, and recordings."
    : hasUnsent && inventory
      ? `Waiting on this device: ${formatUnsentSummary(inventory)}. Signing out removes held answers, drafts, and transcripts on this device.`
      : "This removes this device's copy of your Feed, chats and notes. They stay in your account.";

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <AlertDialogContent data-testid="sign-out-confirm-dialog" className="w-[calc(100%-2rem)] max-w-sm gap-5 p-6">
        <AlertDialogHeader className="gap-2 text-left">
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {sendStatus && <p role="status" className="m-0 text-sm text-muted-foreground">{sendStatus}</p>}
        <div className="flex flex-col gap-2">
          {hasUnsent && online && (
            <Button type="button" onClick={onSendFirst} disabled={busy} className="min-h-11 w-full">
              {sending ? "Sending…" : "Send first"}
            </Button>
          )}
          <Button
            type="button"
            variant={hasUnsent ? "destructive" : "default"}
            onClick={onConfirmSignOut}
            disabled={busy}
            className="min-h-11 w-full"
          >
            {hasUnsent ? "Sign out anyway" : "Sign out"}
          </Button>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy} className="min-h-11 w-full">
            Cancel
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
