import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import { useSoftTheme } from "@/capture/home/softTheme";
import { withDeadline } from "@/lib/abortTimeout";
import { onOpenCaptureSettings, setCaptureSettingsOpen, type SettingsTarget } from "./openCaptureSettings";
import { shellAudioInputs } from "../useAudioInputs";
import { trapTab } from "../focusTrap";
import type * as SettingsModule from "./CaptureSettings";

/** The requesting note can be in a modal, a hidden tab's sibling, or outside Capture altogether. */
export function CaptureSettingsHost({ platform }: { platform: "tauri" | "web" }) {
  const [target, setTarget] = useState<SettingsTarget | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => onOpenCaptureSettings((next) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTarget(next);
  }), []);
  useEffect(() => {
    setCaptureSettingsOpen(target !== null);
    return () => setCaptureSettingsOpen(false);
  }, [target]);
  if (!target) return null;
  return <Dialog.Root open onOpenChange={(open) => { if (!open) setTarget(null); }}>
    <Dialog.Portal container={document.body}>
      <Dialog.Overlay className="fixed inset-0 z-[90] bg-black/40" />
      <SettingsDialog platform={platform} target={target} opener={opener.current} />
    </Dialog.Portal>
  </Dialog.Root>;
}

function SettingsDialog({ platform, target, opener }: {
  platform: "tauri" | "web";
  target: SettingsTarget;
  opener: HTMLElement | null;
}) {
  const theme = useSoftTheme();
  const [panel, setPanel] = useState<typeof SettingsModule | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    void withDeadline(15000, () => import("./CaptureSettings")).then(
      (loaded) => { if (live) setPanel(loaded); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [attempt]);
  return (
    <Dialog.Content className={`soft-skin ${theme} fixed left-1/2 top-1/2 z-[91] max-h-[90dvh] w-[26rem] max-w-[94vw] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl bg-background p-5 text-foreground shadow-xl`}
      data-layout="desktop" data-overlay-open="true" aria-describedby={undefined}
      onKeyDownCapture={(event) => {
        if (event.key !== "Tab" || event.altKey || event.metaKey || event.ctrlKey) return;
        // Radix also loops at the edges on bubble, even when Tab was already handled.
        event.stopPropagation();
        trapTab(event, event.currentTarget);
      }}
      onCloseAutoFocus={(event) => {
        if (opener?.isConnected) { event.preventDefault(); opener.focus(); }
      }}>
      <header className="mb-2 flex items-center justify-between gap-3">
        <Dialog.Title className="text-headline">Capture settings</Dialog.Title>
        <Dialog.Close className="min-h-11 px-2 font-medium text-primary">Done</Dialog.Close>
      </header>
      {panel ? <panel.CaptureSettings variant={platform === "tauri" ? "app" : "microphone-only"} inputs={target === "models" ? null : shellAudioInputs()} dialog={target} />
        : failed ? <p role="alert">Couldn’t load settings. If this keeps happening, reopen the app after recording. <button type="button" className="underline" onClick={() => setAttempt((n) => n + 1)}>Try again</button></p>
        : <p role="status">Opening settings…</p>}
    </Dialog.Content>
  );
}
