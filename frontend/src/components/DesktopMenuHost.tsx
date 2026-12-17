// The web side of the desktop app's menu bar (lib/desktopMenu.ts): keeps the native items'
// enablement in step with what is on screen and carries out the items the web app answers.
// App.tsx loads it lazily, in the desktop app only.
import { useEffect, useRef, useState } from "react";

import { DesktopUpdateDialog } from "@/components/DesktopUpdateDialog";
import {
  registerDesktopUpdateCheck,
  requestDesktopUpdateCheck,
  subscribeDesktopMenuActions,
  syncDesktopMenuState,
  type DesktopMenuAction,
  type DesktopMenuActionSource,
  type DesktopMenuState,
} from "@/lib/desktopMenu";

export interface DesktopMenuHostProps {
  menuState: DesktopMenuState;
  onOpenSettings: () => void;
  onOpenNewChat: () => void;
  onOpenHelpInApp: () => void;
  /** The native side of the actions; the desktop app's by default. */
  actionSource?: DesktopMenuActionSource;
  /** Sends the enablement to the native menu; the desktop app's by default. */
  sync?: (state: DesktopMenuState) => Promise<void>;
}

export function DesktopMenuHost({ menuState, onOpenSettings, onOpenNewChat, onOpenHelpInApp, actionSource,
  sync = syncDesktopMenuState }: DesktopMenuHostProps) {
  const [updateOpen, setUpdateOpen] = useState(false);
  const [checkSeq, setCheckSeq] = useState(0);
  const { settings, newChat, newRecording, helpInApp } = menuState;

  useEffect(() => {
    sync({ settings, newChat, newRecording, helpInApp }).catch((error: unknown) => {
      console.warn("[desktopMenu] Could not update the menu bar", error);
    });
  }, [sync, settings, newChat, newRecording, helpInApp]);

  useEffect(() => registerDesktopUpdateCheck(() => {
    setUpdateOpen(true);
    setCheckSeq(seq => seq + 1);
  }), []);

  // The latest handlers and enablement, read when an action arrives.
  const latest = useRef({ menuState, onOpenSettings, onOpenNewChat, onOpenHelpInApp });
  useEffect(() => {
    latest.current = { menuState, onOpenSettings, onOpenNewChat, onOpenHelpInApp };
  }, [menuState, onOpenSettings, onOpenNewChat, onOpenHelpInApp]);

  useEffect(() => subscribeDesktopMenuActions((action: DesktopMenuAction) => {
    const current = latest.current;
    switch (action) {
      case "check-updates":
        requestDesktopUpdateCheck();
        return;
      case "settings":
        if (current.menuState.settings) current.onOpenSettings();
        return;
      case "new-chat":
        if (current.menuState.newChat) current.onOpenNewChat();
        return;
      case "help":
        if (current.menuState.helpInApp) current.onOpenHelpInApp();
        return;
    }
  }, actionSource), [actionSource]);

  return <DesktopUpdateDialog open={updateOpen} checkSeq={checkSeq} onOpenChange={setUpdateOpen} />;
}

export default DesktopMenuHost;
