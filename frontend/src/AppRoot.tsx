import { lazy, StrictMode, Suspense } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import "./index.css";
import { App } from "./App";
import { CaptureEngineGate } from "./capture/recorder/CaptureEngineGate";
import { PwaPrompts } from "./components/pwa-prompts";
import { RootErrorBoundary } from "./shell/RootErrorBoundary";
import { BrowserOpenHost } from "./shell/BrowserOpenHost";
import { OriginMoveHold } from "./shell/OriginMoveNotice";
import { clearMovedAnswers, decideOriginMove, isLegacyOrigin, type OriginMoveDecision } from "./lib/originMove";
import { AboutRedirect, RootRoute } from "./landing/RootRoute";
import { FeedCardAlias } from "./feed/FeedCardAlias";
import { FEED_ALIAS_PATH } from "./shell/routes";
import { registerWebCaptureEngine } from "./lib/voiceNotes/web/registerWebEngine";
import { registerTinyCloudWebMcp } from "./lib/webMcp";
import { appPlatform } from "./lib/platform";
import { setIOSDynamicTypeScale } from "./lib/dynamicType";
import { setupPwa } from "./lib/pwa";
import { setupDesktopUpdate } from "./lib/desktopUpdate";
import { initSizeClass } from "./lib/sizeClass";
import { initTheme } from "./lib/theme";
import { installDebugLog } from "./lib/debugLog";
import { REPORT_BUG_ENABLED } from "./lib/reportBug/config";
import { installErrorCapture } from "./lib/reportBug/context";
import { billingLinksAllowed } from "./lib/openManageStorage";
import { hideSdkPurchaseLinks } from "./lib/sdkPanelPurchaseLinks";
import { hydrateDurableKeys } from "./lib/durableKeys";
import { startAndroidSessionHydration } from "./lib/androidSessionStore";
import { APP_LOCK_PREFS_KEY } from "./lib/appLock";
import { NATIVE_SESSION_KIND_KEY, NATIVE_SIGN_OUT_PENDING_KEY } from "./lib/openkeyNative";
import { ShareAppUrlListener } from "./capture/share/ShareAppUrlListener";
import { installStatusTapScroll } from "./lib/statusTapScroll";
import { subscribeToForeground } from "./lib/foreground";

const HandoffRoute = lazy(() => import("./handoff/HandoffPage").catch(() => {
  // The route could not mount to consume the fragment captured by index.html.
  window.takeHandoffFragment?.();
  return { default: () => <Navigate to="/" replace /> };
}));

// False on the web and in the desktop (Tauri) app; true only inside the TinyCloud Home mobile app.
const nativeShell = Capacitor.isNativePlatform();

// <html data-platform> for platform-specific CSS; the size class and the theme
// stay current from here on (index.html's inline script set both before paint).
const platform = appPlatform();
const desktopReady = platform === "tauri"
  ? import("./lib/voiceNotes/desktop/desktopVoiceNotes").then(({ registerDesktopVoiceNotes }) => registerDesktopVoiceNotes())
  : undefined;
const root = document.documentElement;
root.dataset.platform = platform;
if (platform === "ios") {
  // Measure UIKit's preferred body size before the routes mount, including the
  // pre-sign-in recorder. The native active event also catches text-size
  // changes made in Control Center while the app remains foregrounded.
  const updateIOSBodyScale = () => {
    const bodyStyle = document.createElement("span");
    bodyStyle.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;font:-apple-system-body";
    document.body.append(bodyStyle);
    const bodySize = Number.parseFloat(getComputedStyle(bodyStyle).fontSize);
    setIOSDynamicTypeScale(root, bodySize);
    bodyStyle.remove();
  };
  updateIOSBodyScale();
  subscribeToForeground(updateIOSBodyScale);
  // The screens scroll inside their own boxes, not the document: the native status-bar tap arrives as a `statusTap` event.
  installStatusTapScroll();
}
initSizeClass();
initTheme();
// The iOS and Android apps open no purchase page, including from the TinyCloud SDK's panel and toasts.
if (!billingLinksAllowed(platform)) hideSdkPurchaseLinks();

// Installable web app: registers the service worker on the web only — never in
// the Capacitor or Tauri shells, and not under `vite dev` unless VITE_PWA_DEV.
setupPwa({
  hasServiceWorker: "serviceWorker" in navigator,
  isCapacitorNative: nativeShell,
  isTauri: "__TAURI_INTERNALS__" in window,
  protocol: window.location.protocol,
  hostname: window.location.hostname,
  port: window.location.port,
  dev: import.meta.env.DEV,
  devEnabled: import.meta.env.VITE_PWA_DEV === "true",
});
// The desktop app's in-app auto-updater state (its updater runs in Rust).
if ("__TAURI_INTERNALS__" in window) {
  setupDesktopUpdate().catch((error: unknown) => console.warn("[desktop-update] unavailable:", error));
}

registerWebCaptureEngine();
registerTinyCloudWebMcp();

// tinycloud.chat and home.tinycloud.xyz serve this same build; their visitors move to tinycloud.one (path, query and
// #hash kept) once that origin serves this build, unless recordings or answers saved only in this origin's storage would
// be left behind, or this page must finish here (originMove.ts `originMoveExemption`). Only those hosts read anything here.
const originMove: Promise<OriginMoveDecision> = isLegacyOrigin(window.location)
  ? decideOriginMove({ location: window.location, opener: window.opener != null })
  : Promise.resolve({ kind: "stay" });

// TC-3716: the Report a bug sheet's recent errors (memory only; flag off, nothing is collected).
if (REPORT_BUG_ENABLED) installErrorCapture(window);

// Start the Preferences reads before route effects. Auth and app lock await their own keys.
void installDebugLog().catch((error: unknown) => console.error("[DebugLog] Could not install logging", error));
void hydrateDurableKeys([APP_LOCK_PREFS_KEY, NATIVE_SESSION_KIND_KEY, NATIVE_SIGN_OUT_PENDING_KEY]);
startAndroidSessionHydration();

export async function loadRoutes() {
  const [move] = await Promise.all([originMove, desktopReady]);
  if (move.kind === "move") {
    clearMovedAnswers();
    window.location.replace(move.url);
    return null;
  }
  return (
    <StrictMode>
      <RootErrorBoundary>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<RootRoute />} />
            <Route path="/handoff" element={<Suspense><HandoffRoute /></Suspense>} />
            <Route path="/about" element={<AboutRedirect />} />
            <Route path={`${FEED_ALIAS_PATH}/:cardId`} element={<FeedCardAlias />} />
            <Route path="/chat/*" element={<CaptureEngineGate><App /></CaptureEngineGate>} />
            <Route path="/s/:id" element={<CaptureEngineGate><App /></CaptureEngineGate>} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          {Capacitor.isNativePlatform() && <ShareAppUrlListener />}
          {/* Inside the router: the notice's counts link to the Library and the Recording tab. */}
          {move.kind === "hold" && <OriginMoveHold />}
        </BrowserRouter>
        <PwaPrompts />
        {(nativeShell || platform === "tauri") && <BrowserOpenHost />}
      </RootErrorBoundary>
    </StrictMode>
  );
}
