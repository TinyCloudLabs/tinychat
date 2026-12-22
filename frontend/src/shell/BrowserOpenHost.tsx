import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useState } from "react";
import { BROWSER_OPEN_EVENT, type BrowserOpenState } from "@/lib/browserOpen";

/** A system browser launch can fail from any screen, including inside another dialog. */
export function BrowserOpenHost() {
  const [pending, setPending] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const update = (event: Event) => {
      const state = (event as CustomEvent<BrowserOpenState>).detail;
      setPending((count) => state === "opening" ? count + 1 : Math.max(0, count - 1));
      if (state === "failed") setFailed(true);
    };
    window.addEventListener(BROWSER_OPEN_EVENT, update);
    return () => window.removeEventListener(BROWSER_OPEN_EVENT, update);
  }, []);
  if (!failed) return pending > 0 ? <p role="status" className="fixed inset-x-0 top-0 z-[100] bg-background p-3 text-center">Opening browser…</p> : null;
  return <Dialog.Root open onOpenChange={setFailed}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/40" />
      <Dialog.Content className="fixed left-1/2 top-1/2 z-[101] w-80 max-w-[94vw] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-background p-5 text-foreground shadow-xl">
        <Dialog.Title className="font-semibold">Couldn’t open the browser</Dialog.Title>
        <Dialog.Description className="my-2">Check that a default browser is available, then try the link again.</Dialog.Description>
        <Dialog.Close className="min-h-11 font-medium text-primary">Back</Dialog.Close>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
