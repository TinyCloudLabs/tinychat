import { useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { DownloadIcon, RefreshCwIcon, type LucideIcon } from "lucide-react";

import {
  FloatingPill,
  FloatingPillAction,
  FloatingPillDismissButton,
  FloatingPillHost,
} from "@/components/FloatingPill";
import { APP_NAME } from "@/lib/homeSite";
import { PlatformContext } from "@/lib/platform";
import { useSignedIn } from "@/lib/signedIn";
import { applyUpdate, getPwaState, promptInstall, subscribePwa } from "@/lib/pwa";
import { setPwaPromptVisibility } from "@/lib/pwaPromptVisibility";
import {
  getDesktopUpdateState,
  installDesktopUpdate,
  subscribeDesktopUpdate,
  type DesktopUpdateState,
} from "@/lib/desktopUpdate";

const IDLE_DESKTOP_UPDATE: DesktopUpdateState = { phase: "idle" };
const noopSubscribe = () => () => {};
const getIdleDesktopUpdateState = () => IDLE_DESKTOP_UPDATE;

const INSTALL_DISMISSED_KEY = "xyz.tinycloud.tinychat:pwa-install-dismissed";
/** "Not now" hides the install offer for this long. */
const INSTALL_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

function installSnoozed(): boolean {
  try {
    const at = Number(window.localStorage.getItem(INSTALL_DISMISSED_KEY));
    return Number.isFinite(at) && Date.now() - at < INSTALL_SNOOZE_MS;
  } catch {
    return false;
  }
}

/** No install offer until the visitor has signed in. */
export function installOffered(input: { canInstall: boolean; installDismissed: boolean; signedIn: boolean }): boolean {
  return input.canInstall && !input.installDismissed && input.signedIn;
}

/**
 * The app's update and install prompts, one at a time: the desktop app's "Restart to update" (lib/desktopUpdate.ts,
 * offered only while no recording is in progress), the PWA's "Update available — Reload", and, on Chromium only,
 * "Install TinyCloud One". The PWA store never flips in the native shells, on iOS or once installed; the desktop offer
 * exists only in the desktop app.
 */
export function PwaPrompts() {
  const { updateReady, canInstall } = useSyncExternalStore(subscribePwa, getPwaState, getPwaState);
  const platform = useContext(PlatformContext);
  const isDesktop = platform === "tauri" || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);
  const desktopState = useSyncExternalStore(
    isDesktop ? subscribeDesktopUpdate : noopSubscribe,
    isDesktop ? getDesktopUpdateState : getIdleDesktopUpdateState,
    getIdleDesktopUpdateState,
  );
  const [desktopUpdateDismissed, setDesktopUpdateDismissed] = useState<string | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [installDismissed, setInstallDismissed] = useState(installSnoozed);
  const signedIn = useSignedIn();

  useEffect(() => {
    if (!updateReady) setUpdateDismissed(false);
  }, [updateReady]);

  // "Later" hides this version's offer for this session; a newer download offers again.
  const desktopReady =
    desktopState.phase === "ready" && !desktopState.recordingBlocked
      ? desktopState.version
      : null;
  const showDesktopUpdate = desktopReady !== null && desktopReady !== desktopUpdateDismissed;
  const showUpdate = !showDesktopUpdate && updateReady && !updateDismissed;
  const showInstall = !showDesktopUpdate && !showUpdate && installOffered({ canInstall, installDismissed, signedIn });
  const visible = showDesktopUpdate || showUpdate || showInstall;

  // Before paint, so a page's own pill in the same spot is never drawn together with a prompt.
  useLayoutEffect(() => setPwaPromptVisibility(visible), [visible]);
  useLayoutEffect(() => () => setPwaPromptVisibility(null), []);

  if (showDesktopUpdate) {
    return (
      <PromptPill
        icon={RefreshCwIcon}
        action="Restart to update"
        onAction={() => void installDesktopUpdate()}
        dismiss="Later"
        onDismiss={() => setDesktopUpdateDismissed(desktopReady)}
      >
        {APP_NAME} {desktopReady} is ready.
      </PromptPill>
    );
  }

  if (showUpdate) {
    return (
      <PromptPill
        icon={RefreshCwIcon}
        action="Reload"
        onAction={applyUpdate}
        dismiss="Later"
        onDismiss={() => setUpdateDismissed(true)}
        oneRow
      >
        Update available.
      </PromptPill>
    );
  }

  if (showInstall) {
    return (
      <PromptPill
        icon={DownloadIcon}
        action="Install"
        onAction={() => void promptInstall()}
        dismiss="Not now"
        onDismiss={() => {
          try {
            window.localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now()));
          } catch {
            // Storage unavailable: hidden for this page only.
          }
          setInstallDismissed(true);
        }}
      >
        Install {APP_NAME} as an app.
      </PromptPill>
    );
  }

  return null;
}

function PromptPill({ icon: Icon, action, onAction, dismiss, onDismiss, oneRow = false, children }: {
  icon: LucideIcon;
  action: string;
  onAction: () => void;
  dismiss: string;
  onDismiss: () => void;
  /** The text fits next to the buttons on the smallest phone. */
  oneRow?: boolean;
  children: ReactNode;
}) {
  return (
    <FloatingPillHost role="status" zIndex={50} clearsContent>
      <FloatingPill variant={oneRow ? "action" : "wrappingAction"}>
        <span className="flex min-w-0 flex-auto items-center gap-2.5">
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0">{children}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
          <FloatingPillAction onClick={onAction}>{action}</FloatingPillAction>
          <FloatingPillDismissButton label={dismiss} onClick={onDismiss} />
        </span>
      </FloatingPill>
    </FloatingPillHost>
  );
}
