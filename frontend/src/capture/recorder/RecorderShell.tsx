// The app's shell with the recorder's presentations in their slots: the Ribbon
// above the tab bar on a phone held upright, floating on the rail, the dock in
// the sidebar, and the full-page recorder. App and the browser harnesses render
// this inside the one RecorderProvider.
import { useMemo, useState } from "react";
import { useNavKind } from "@/shell/navItems";
import { AppShell, type AppShellProps } from "@/shell/AppShell";
import { limitNoticeShown, MinimizedAlert } from "./final/MinimizedAlert";
import { MinimizedProvider } from "./final/MinimizedProvider";
import { showsMinimizedError } from "./final/minimizedView";
import { useLiveStartDriver } from "./final/desktop/liveStart";
import { useNotesLifecycle } from "./final/notes/notesLifecycle";
import { FloatingRibbon, Ribbon } from "./final/Ribbon";
import { ShellChrome } from "./final/shell/ShellChrome";
import { SidebarDock } from "./final/SidebarDock";
import { ShellNoteNotice, useShellNoteNotice } from "./final/UnsavedNoteNotice";
import { Island, islandState } from "./Island";
import { RailLiveButton } from "./RailLiveButton";
import { islandShown, useRecorder } from "./RecorderProvider";
import { CaptureSourceUnconfirmedIndicator } from "./CaptureSourceUnconfirmedIndicator";
import { KeepRecordingPrompt } from "./KeepRecordingPrompt";
import { RecordingOverlay } from "./RecordingOverlay";
import { SidebarLiveCard } from "./SidebarLiveCard";

type RecorderShellProps = Omit<AppShellProps, "island" | "railLive" | "sidebarLive"> & {
  /** Opens a saved note (the receipt's and the island's Open). */
  onOpenNote?: (id: string) => void;
};

function RecorderNotesLifecycle() {
  useNotesLifecycle();
  useLiveStartDriver();
  return null;
}

/**
 * The Soft-skin recorder minimised (TC-870): a Ribbon above the tab bar, the
 * same Ribbon floating on the rail, a dock in the sidebar. They stand in for
 * the island, the rail button and the sidebar card while recording; once it
 * stops, those keep showing the saving, saved and "Save now" states.
 */
export function RecorderShell({ onOpenNote, ...shell }: RecorderShellProps) {
  const recorder = useRecorder();
  const navKind = useNavKind();
  const [recorderHost, setRecorderHost] = useState<HTMLElement | null>(null);
  const minimized = islandShown(recorder);
  const recording = islandState(recorder) === "live";
  const minimizedError = showsMinimizedError(recorder);
  const railHasIsland = minimized && navKind === "rail" && (recording || minimizedError || limitNoticeShown(recorder));
  const noteNotice = useShellNoteNotice();

  // Memoize slot elements on the boolean layout flags so routine RecorderContext
  // updates (checkpoints, save progress, note edits, sheet toggles) do not churn
  // AppShell's props and re-render mounted surfaces underneath.
  const island = useMemo(() => {
    let content = null;
    if (minimized && navKind === "tabbar") {
      content = recording ? (
        <div className="px-[14px] py-1">
          <MinimizedAlert />
          <Ribbon />
        </div>
      ) : (
        <div className="px-3 py-1">
          <MinimizedAlert />
          <Island onOpenNote={onOpenNote} />
        </div>
      );
    } else if (railHasIsland) {
      content = <FloatingRibbon ribbon={recording} />;
    }
    if (noteNotice && navKind === "tabbar") {
      return (
        <>
          <ShellNoteNotice layout="tabbar" />
          {content}
        </>
      );
    }
    return content;
  }, [minimized, navKind, recording, railHasIsland, noteNotice, onOpenNote]);

  const railLive = useMemo(() => (recording ? null : <RailLiveButton />), [recording]);
  const sidebarAlert = minimized && minimizedError;
  const sidebarLive = useMemo(() => {
    const dock = minimized && recording ? <SidebarDock /> : null;
    const sidebarCard = recording ? dock : <SidebarLiveCard />;
    if (!sidebarAlert && !sidebarCard) return null;
    return (
      <>
        {sidebarAlert ? <MinimizedAlert layout="desktop" /> : null}
        {sidebarCard}
      </>
    );
  }, [minimized, recording, sidebarAlert]);

  return (
    <MinimizedProvider>
      <RecorderNotesLifecycle />
      <ShellChrome />
      <AppShell
        {...shell}
        island={island}
        recorderHost={setRecorderHost}
        railLive={railLive}
        sidebarLive={sidebarLive}
      />
      <CaptureSourceUnconfirmedIndicator />
      <KeepRecordingPrompt />
      {navKind === "tabbar" ? null : <ShellNoteNotice layout="beside" />}
      <RecordingOverlay onOpenNote={onOpenNote} desktopHost={recorderHost} />
    </MinimizedProvider>
  );
}
