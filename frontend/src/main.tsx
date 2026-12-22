import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { captureShareLinkFromLocation } from "./lib/nativeShares/link";
import { markBoot } from "./lib/bootMarks";
import { markExo } from "./lib/perfMarks";

// Move share credentials out of the URL before any diagnostics or routes load.
captureShareLinkFromLocation();
markExo("exo:boot");

const root = createRoot(document.getElementById("root")!);
flushSync(() => root.render(<div className="boot-status" role="status">Opening TinyCloud One…</div>));

async function ensureEd25519(): Promise<void> {
  try {
    // Fast feature check: skip downloading the polyfill bundle on browsers with native Ed25519.
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof subtle.generateKey === "function") {
      await subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
      return;
    }
  } catch {
    // Fall through to the polyfill when native Ed25519 is unavailable.
  }
  try {
    const { installEd25519Polyfill } = await import("./lib/ed25519Polyfill");
    await installEd25519Polyfill();
  } catch (error: unknown) {
    console.error(`[webcrypto] Ed25519 probe failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}

function hasPersistedSessionHint(): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    if (storage.getItem("tinychat_session")) return true;
    if (storage.getItem("xyz.tinycloud.tinychat:auth-kind") === "native") return true;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith("tinycloud:session:") && storage.getItem(key)) return true;
    }
  } catch {
    // Storage unavailable; skip prewarm.
  }
  return false;
}

function hasAdmittedBotsHint(): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith("tinychat:bots-admitted:v1:") && storage.getItem(key) === "1") return true;
    }
  } catch {
    // Storage unavailable; skip preload.
  }
  return false;
}

async function start(paintFrame: Promise<void>) {
  markBoot("tc:boot");
  // Start downloading AppRoot, probing Ed25519, prefetching the last account's local copies,
  // and prewarming WASM (when a persisted session exists) in parallel with the boot frame.
  const cryptoReady = ensureEd25519();
  void import("./lib/localFirst/localCache")
    .then(({ prefetchLocalProjections }) => prefetchLocalProjections(["home-feed", "thread-index", "memory", "bot-chat"]))
    .catch(() => {});
  if (hasPersistedSessionHint()) {
    void import("@tinycloud/web-sdk")
      .then(({ BrowserWasmBindings }) => new BrowserWasmBindings().ensureInitialized())
      .catch(() => {});
  }
  if (window.location.pathname.startsWith("/chat") && hasAdmittedBotsHint()) {
    void import("./bots/BotsSurface").catch(() => {});
    void import("./bots/lazyBotNav").then(({ preloadBotNav }) => preloadBotNav()).catch(() => {});
  }
  const appRootPromise = import("./AppRoot");
  try {
    const [{ loadRoutes }] = await Promise.all([appRootPromise, cryptoReady]);
    const routes = await loadRoutes();
    await paintFrame;
    if (routes) root.render(routes);
  } catch (error) {
    console.error("[Boot] Could not load the app", error);
    await paintFrame;
    root.render(
      <div className="boot-status" role="alert">
        TinyCloud One couldn’t open. <button onClick={() => location.reload()}>Reload</button>
      </div>,
    );
  }
}

// Keep the boot shell painted for a frame before mounting routes, without delaying downloads. A hidden tab also needs to load.
const paintFrame = new Promise<void>((resolve) => {
  const fallback = window.setTimeout(() => {
    cancelAnimationFrame(frame);
    resolve();
  }, 32);
  const frame = requestAnimationFrame(() => {
    window.clearTimeout(fallback);
    resolve();
  });
});
void start(paintFrame);
