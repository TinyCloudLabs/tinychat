import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { STORAGE_READ_ONLY_NOTICE } from "@/lib/storageStatus";
import { StorageFullActions, type StorageFullActionsProps } from "./StorageFullActions";

export function StorageFullDialog({ open, onOpenChange, ...actions }: StorageFullActionsProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg gap-5 rounded-xl">
        <DialogHeader>
          <DialogTitle>Storage full</DialogTitle>
          <DialogDescription>{STORAGE_READ_ONLY_NOTICE}</DialogDescription>
        </DialogHeader>
        <StorageFullActions {...actions} />
      </DialogContent>
    </Dialog>
  );
}
