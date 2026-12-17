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

async function start() {
  markBoot("tc:boot");
  // Older Android WebViews need the Ed25519 shim before sign-in or restore can use WebCrypto.
  const cryptoReady = import("./lib/ed25519Polyfill").then(({ installEd25519Polyfill }) =>
    installEd25519Polyfill(),
  ).catch((error: unknown) => {
    console.error(`[webcrypto] Ed25519 probe failed: ${error instanceof Error ? error.name : "unknown error"}`);
  });
  // The last account's local feed copy starts loading now, beside the app graph and the session restore, so the feed's
  // first card does not wait for an IndexedDB read after sign-in (localCache.ts; only that account's own read takes it).
  void import("./lib/localFirst/localCache").then(({ prefetchLocalProjections }) => prefetchLocalProjections()).catch(() => {});
  try {
    const [{ loadRoutes }] = await Promise.all([import("./AppRoot"), cryptoReady]);
    const routes = await loadRoutes();
    if (routes) root.render(routes);
  } catch (error) {
    console.error("[Boot] Could not load the app", error);
    root.render(
      <div className="boot-status" role="alert">
        TinyCloud One couldn’t open. <button onClick={() => location.reload()}>Reload</button>
      </div>,
    );
  }
}

// Give the boot shell a frame before loading the app graph. A hidden tab also needs to load.
const frame = requestAnimationFrame(() => {
  window.clearTimeout(fallback);
  window.setTimeout(start, 0);
});
const fallback = window.setTimeout(() => {
  cancelAnimationFrame(frame);
  void start();
}, 100);
