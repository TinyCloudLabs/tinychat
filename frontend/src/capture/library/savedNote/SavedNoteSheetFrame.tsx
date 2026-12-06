import "../../recorder/final/soft.css";
import "./savedNoteSheet.css";
import * as Dialog from "@radix-ui/react-dialog";
import { XIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { SAVED_NOTE_COPY as COPY } from "./savedNoteCopy";

interface SavedNoteSheetFrameProps extends Pick<ComponentProps<typeof Dialog.Content>, "onEscapeKeyDown" | "onOpenAutoFocus"> {
  id: string;
  theme: "night" | "day";
  title: string;
  meta?: string;
  renameTitle?: (heading: ReactNode) => ReactNode;
  activityControl?: ReactNode;
  shareControl?: ReactNode;
  onClose: () => void;
  confirming?: boolean;
  bottom?: number;
  children: ReactNode;
  footer?: ReactNode;
}

/** The dialog shell is available before the saved note's editor and player load. */
export function SavedNoteSheetFrame(props: SavedNoteSheetFrameProps) {
  const heading = <Dialog.Title className="soft-title sn-title" data-testid="note-detail">{props.title}</Dialog.Title>;
  return (
    <Dialog.Root open onOpenChange={(open) => !open && props.onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="sn-overlay" />
        <Dialog.Content
          className={`soft-skin soft-${props.theme} sn-sheet`}
          data-layout="phone"
          data-testid="saved-note-sheet"
          data-note-id={props.id}
          data-lifted={props.bottom !== undefined}
          style={props.bottom === undefined ? undefined : { bottom: props.bottom }}
          onEscapeKeyDown={props.onEscapeKeyDown}
          onOpenAutoFocus={props.onOpenAutoFocus}
        >
          <div className="sn-sheet-scroll">
            <div className="sn-sheet-body" inert={props.confirming}>
              <div className="sn-sheet-head">
                <div className="sn-sheet-heading">{props.renameTitle?.(heading) ?? heading}</div>
                {props.activityControl}
                <div className="sn-share-slot">{props.shareControl}</div>
                <Dialog.Close className="sn-x" aria-label={COPY.close}>
                  <XIcon aria-hidden="true" size={18} />
                </Dialog.Close>
              </div>
              <Dialog.Description className="sn-meta">{props.meta ?? COPY.loading}</Dialog.Description>
              {props.children}
            </div>
          </div>
          {props.footer}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
