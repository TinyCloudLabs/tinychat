import fs from "fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "path";
import { fileURLToPath } from "url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { VitePWA } from "vite-plugin-pwa";
import { firstNonEmpty } from "./src/lib/buildEnv";
import { deferSdkWasmInitialization, extractInlinedSdkWasm, extractInlinedWorkerWasm } from "./src/lib/sdkWasmAsset";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const requireFromApp = createRequire(import.meta.url);

const TITANET_MODEL_SOURCE = "https://github.com/TinyCloudLabs/tinychat-assets/releases/download/titanet-large-v1";

// The desktop app's "Record this call" tile (src/callPrompt): a second page, not a route, so its window never loads the
// app's entry chunk. The index.html hooks below (preloads, preconnects) are not for it.
const CALL_PROMPT_PAGE = "call-prompt.html";
const isCallPromptPage = (ctx: { filename: string }) => path.basename(ctx.filename) === CALL_PROMPT_PAGE;

// Workbox tests pathname + search, so exact endpoints may also end with a query.
export const appShellExclusions = [/^\/agents(?:\/|\?|$)/, /^\/api(?:\/|\?|$)/, /^\/voiceprint-connect(?:\/|\?|$)/];

/**
 * The tile page as small as it can be: without Vite's modulepreload polyfill, which a second page would otherwise move
 * out of the app's entry chunk into a shared chunk the app then loads too, and without the web app's manifest link.
 * Placed after VitePWA, which adds that link.
 */
function callPromptPage(): Plugin {
  const polyfill = 'import "vite/modulepreload-polyfill";\n';
  return {
    name: "tinychat-call-prompt-page",
    apply: "build",
    enforce: "post",
    transform(code, id) {
      if (path.basename(id) !== CALL_PROMPT_PAGE || !code.startsWith(polyfill)) return null;
      return { code: code.slice(polyfill.length), map: null };
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        return isCallPromptPage(ctx) ? html.replace(/<link rel="manifest"[^>]*>/, "") : html;
      },
    },
  };
}

/**
 * Emit the SDK WASM as a separate asset. The SDK's ensureInitialized() starts the fetch when it needs the bindings
 * (e.g. session restore). `vite dev` keeps the SDK as published. Workers are separate Rollup builds that run only
 * `worker.plugins`: there the @tinycloud/replica kv-storage worker's inlined copy of the same WASM becomes a URL to
 * the same content-hashed asset (one file in dist, cached once). A worker has no `document`, which Rollup's iife URL
 * expression reads: there the URL resolves against the worker script's own location.
 */
function sdkWasmAsset({ worker = false } = {}): Plugin {
  const wasmName = "tinycloud_web_sdk_rs_bg.wasm";
  return {
    name: "tinycloud-sdk-wasm-asset",
    apply: "build",
    enforce: "pre",
    resolveFileUrl: worker
      ? ({ fileName, relativePath }) =>
        path.basename(fileName).startsWith("tinycloud_web_sdk_rs_bg") ? `new URL(${JSON.stringify(relativePath)}, self.location.href).href` : null
      : undefined,
    transform(code, id) {
      const urlFor = (base64: string) =>
        `import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: "asset", name: wasmName, source: Buffer.from(base64, "base64") })}`;
      if (/[\\/]@tinycloud[\\/]replica[\\/]dist[\\/]kv-storage\.worker[.\w]*\.js$/.test(id)) {
        const extracted = extractInlinedWorkerWasm(code, urlFor);
        return extracted && { code: extracted.code, map: null };
      }
      if (!/[\\/]@tinycloud[\\/]web-sdk[\\/]dist[\\/]index\.mjs$/.test(id)) return null;
      const extracted = extractInlinedSdkWasm(code, urlFor);
      return extracted && { code: deferSdkWasmInitialization(extracted.code), map: null };
    },
  };
}

/**
 * `packages/client/dist/manifest.js` only uses `composeManifestRequest`, `loadManifest`, and `resolveManifest`,
 * all of which `@tinycloud/web-sdk` already bundles and re-exports. Redirecting that single static import during
 * production builds avoids duplicating `@tinycloud/sdk-core` inside `AppRoot` while keeping `packages/client`
 * unit tests independent of `@tinycloud/web-sdk` stubs.
 */
function dedupClientManifestSdkCore(): Plugin {
  return {
    name: "tinychat-dedup-client-manifest-sdk-core",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      if (
        source === "@tinycloud/sdk-core"
        && importer
        && /[\\/]packages[\\/]client[\\/](dist|src)[\\/]manifest\.[jt]s$/.test(importer)
      ) {
        return this.resolve("@tinycloud/web-sdk", importer, { skipSelf: true });
      }
      return null;
    },
  };
}

/** A polyfill shim's file: the ESM build under `vite dev`, the CommonJS build (as before) for `vite build`. */
function resolveShim(id: string, command: "serve" | "build"): string {
  return command === "serve" ? fileURLToPath(import.meta.resolve(id)) : requireFromApp.resolve(id);
}

// The build line's baseline (TC-840): the shared web/desktop/mobile version
// frontend/package.json owns, the commit being built, and the channel
// (VITE_EXO_CHANNEL for the pipeline; `vite dev` reports "dev"). The pipeline
// may also inject VITE_EXO_BUILD_NUMBER (the desktop build does: its
// CFBundleVersion); native builds read their own numbers at runtime.
// package.json is a known file: the cast names its one field, nothing else.
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as { version?: string };
const exoBuildInfo = {
  version: pkg.version,
  // First non-empty wins: an exported-but-empty variable must not shadow the fallbacks.
  commit: firstNonEmpty(
    process.env.VITE_EXO_BUILD_COMMIT,
    process.env.CF_PAGES_COMMIT_SHA,
    process.env.GITHUB_SHA,
    (() => {
      try {
        return execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir }).toString().trim();
      } catch {
        return undefined;
      }
    })(),
  ),
  build: firstNonEmpty(process.env.VITE_EXO_BUILD_NUMBER),
  channel: firstNonEmpty(process.env.VITE_EXO_CHANNEL),
};

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, rootDir, "VITE_");
  // The signed desktop, TestFlight and Play workflows set the channel explicitly.
  // An explicit switch (including Pages previews) always wins.
  const voiceprints = env.VITE_BIOMETRICS_VOICEPRINTS === undefined
    ? env.VITE_EXO_CHANNEL === "beta"
    : env.VITE_BIOMETRICS_VOICEPRINTS === "true";
  if (command === "build") {
    const origin = env.VITE_EXO_PTX_UPLOAD_ORIGIN;
    let valid = false;
    try {
      const url = new URL(origin);
      valid = url.protocol === "https:" && !!url.hostname && !url.username && !url.password
        && !url.search && !url.hash && url.pathname === "/"
        && origin.replace(/\/$/, "") === url.origin;
    } catch { /* invalid origin */ }
    if (!valid)
      throw new Error("VITE_EXO_PTX_UPLOAD_ORIGIN must be a bare HTTPS origin for production builds");
  }
  return ({
  define: {
    "import.meta.env.VITE_BIOMETRICS_VOICEPRINTS": JSON.stringify(String(voiceprints)),
    __EXO_BUILD_INFO__: JSON.stringify({ ...exoBuildInfo, channel: exoBuildInfo.channel ?? (command === "serve" ? "dev" : undefined) }),
    // One Apps origin lists (src/apps/registry.ts). Fail-closed: production unless `vite dev`, or a Cloudflare Pages
    // build of exactly the feat/one-apps branch (its alias is the one preview origin the apps accept).
    __ONE_APPS_BUILD_KIND__: JSON.stringify(
      command === "serve" ? "dev" : process.env.CF_PAGES_BRANCH === "feat/one-apps" ? "preview" : "production",
    ),
  },
  // The client-side TEE verifier (@redpill-ai/verifier + @peculiar/x509) is
  // Node-oriented and uses `Buffer` for base64↔bytes and ASN.1/cert parsing.
  // Vite externalizes Node builtins in the browser, which silently broke the
  // GPU cert-chain check and an on-chain quote encoding. Polyfill the globals.
  plugins: [
    // Serve verified model parts from the app's origin on enabled builds.
    // Keep each part below Pages' per-file limit.
    voiceprints && {
      name: "tinychat-titanet-model",
      apply: "build",
      async generateBundle() {
        const digest = createHash("sha256");
        for (let i = 0; i < 4; i++) {
          const partName = `titanet-large.onnx.part${i}`;
          const url = `${TITANET_MODEL_SOURCE}/${partName}`;
          let bytes: ArrayBuffer;
          try {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            bytes = await response.arrayBuffer();
          } catch (cause) {
            throw new Error(`Failed to download TitaNet model part from ${url}: ${String(cause)}`, { cause });
          }
          const source = new Uint8Array(bytes);
          digest.update(source);
          this.emitFile({ type: "asset", fileName: `models/${partName}`, source });
        }
        if (digest.digest("hex") !== "d51abcf31717ef28162f26acb9d44dd4127c3d44c9b8624f699f3425daca8e77") {
          throw new Error("TitaNet model checksum mismatch");
        }
      },
    },
    {
      name: "tinychat-agent-artifacts",
      apply: "build",
      buildStart() {
        for (const script of ["build-agent-skills.mjs", "build-agent-setup.mjs"]) {
          execFileSync("node", [path.join(rootDir, "../scripts", script)], { stdio: "inherit" });
        }
      },
    },
    {
      // tinycloud.chat moves a visitor to home.tinycloud.xyz only once this file there names the commit the
      // visitor's bundle was built from (src/lib/originMove.ts `canonicalServesThisBuild`).
      name: "tinychat-version-json",
      apply: "build",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "version.json", source: `${JSON.stringify({ commit: exoBuildInfo.commit ?? null })}\n` });
      },
    },
    sdkWasmAsset(),
    dedupClientManifestSdkCore(),
    {
      // index.html carries the Content-Security-Policy for the phone apps (TC-3878). `vite dev` injects an inline
      // React-refresh script and opens an HMR socket, which that policy blocks, and the phone live-reload shell
      // (EXO_DEV_SERVER_URL) loads this dev server: so dev serves the page without the tag. Builds keep it.
      name: "tinychat-dev-no-csp",
      apply: "serve",
      transformIndexHtml: (html) => html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i, ""),
    },
    {
      // The desktop app (Tauri) builds this same index.html, and a browser enforces the meta policy alongside the
      // desktop app's own (desktop/src-tauri/tauri.conf.json). Its webview reaches its own process over ipc: (or
      // http://ipc.localhost on Windows), so only a desktop build's copy of the meta policy names those sources;
      // the web header and the web and phone builds never do. The Tauri CLI sets TAURI_ENV_PLATFORM for
      // beforeBuildCommand and beforeDevCommand. The call prompt tile's page (CALL_PROMPT_PAGE) has no meta policy to
      // extend: its window has only the desktop app's own.
      name: "tinychat-desktop-ipc-csp",
      apply: "build",
      transformIndexHtml(html, ctx) {
        if (!process.env.TAURI_ENV_PLATFORM || (ctx && isCallPromptPage(ctx))) return html;
        const marker = "connect-src 'self' ";
        if (html.split(marker).length !== 2) throw new Error("index.html's Content-Security-Policy must carry exactly one connect-src 'self'");
        return html.replace(marker, `${marker}ipc: http://ipc.localhost `);
      },
    },
    {
      // Open the connections to the TinyCloud node and the backend while the bundle loads, so the
      // first request after sign-in restore does not also pay DNS, TCP and TLS (two round trips to
      // the node's gateway). Only origins this build is configured with; dev without them adds none.
      name: "tinychat-preconnect",
      transformIndexHtml(_html, ctx) {
        if (isCallPromptPage(ctx)) return;
        const env = loadEnv(mode, rootDir, "VITE_");
        const openkeyOrigin = env.VITE_OPENKEY_HOST || "https://openkey.so";
        const origins = [env.VITE_TINYCLOUD_HOST, env.VITE_BACKEND_URL, openkeyOrigin].flatMap((value) => {
          try { return value ? [new URL(value).origin] : []; } catch { return []; }
        });
        // The SDK's fetches are CORS without credentials: `crossorigin` makes the preconnected socket the one they use.
        return [...new Set(origins)].flatMap((href) => [
          { tag: "link", attrs: { rel: "preconnect", href, crossorigin: "" }, injectTo: "head-prepend" as const },
          { tag: "link", attrs: { rel: "dns-prefetch", href }, injectTo: "head-prepend" as const },
        ]);
      },
    },
    nodePolyfills({ globals: { Buffer: true, process: true, global: true } }),
    react(),
    // Installable web app (PWA). Builds dist/manifest.webmanifest (linked from index.html) and a Workbox
    // service worker, dist/sw.js, that precaches the app shell. Registration is ours, not the plugin's
    // (src/lib/pwa.ts): the same dist is bundled into the Tauri and Capacitor shells, which must never
    // register it, and an update waits for the user's "Reload" instead of swapping the shell under them.
    VitePWA({
      registerType: "prompt",
      injectRegister: false,
      // `vite dev` serves no worker unless VITE_PWA_DEV=true (src/lib/pwa.ts checks the same flag).
      devOptions: { enabled: process.env.VITE_PWA_DEV === "true" },
      manifest: {
        // home.tinycloud.xyz's installed-app id since TC-2387, so existing Home installs stay one app.
        id: "/chat/feed",
        name: "TinyCloud One",
        short_name: "TinyCloud One",
        description: "Your feed, chat, recordings and apps, in your TinyCloud space.",
        // `/` opens the first screen the user chose (Feed unless they picked Apps).
        start_url: "/",
        scope: "/",
        display: "standalone",
        // A manifest takes one color: Day's --background (lib/theme.ts THEME_COLOR). index.html's
        // theme-color metas follow light/dark at runtime.
        theme_color: "#FFFFFF",
        background_color: "#FFFFFF",
        categories: ["productivity"],
        // Generated by mobile/scripts/brand-assets.py from the same mark as the mobile app icons.
        icons: [
          { src: "/icons/pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
          { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      // globPatterns below already picks up the icons and the manifest.
      includeManifestIcons: false,
      workbox: {
        // Precache the app shell only: index.html, every JS/CSS chunk (lazy ones included, so an
        // offline launch never misses a chunk), the icons and the display font. /agents/* is
        // published docs, not the app.
        globPatterns: ["**/*.{html,js,css,wasm,png,svg,ico,webmanifest,woff2}"],
        // The desktop-only window API chunk (see build.rollupOptions): a web install can never reach it.
        // The notes renderer's WASM (7.7 MB, lazy: first Preview) is cached at runtime below, so a
        // first visit never downloads it.
        // The local-replication chunks (kv-storage + its worker, replica, profile-gate) are only
        // fetched when the replication flag is ON (lazy import in lib/replication); runtime-cached below.
        // assets/404.html is Pages' answer for a missing build file (public/assets/404.html), never a page to cache.
        globIgnores: [
          // Neither the speaker model nor its runtime belongs in the install-time download.
          "assets/titanet*.js", "assets/ort-wasm-*.wasm", "models/**",
          // Pages redirects directory indexes; OAuth must always reach the current network callback.
          "voiceprint-connect/**",
          "agents/**", "assets/tauri-window-*.js", "**/franken_markdown_bg*.wasm",
          "assets/kv-storage*.js", "assets/replica-*.js", "assets/profile-gate-*.js", "assets/404.html",
          // The desktop app's tile page and its own script and style (src/callPrompt): a web install never shows it.
          "call-prompt.html", "assets/call-prompt-*.js", "assets/call-prompt-*.css",
          // Cloudflare Pages consumes _worker.js as its Worker and returns index.html for /_worker.js.
          "_worker.js",
          "sign-out-clear.json",
        ],
        // An offline web launch needs the deferred app JS (over Workbox's 2 MiB default) and the SDK WASM.
        maximumFileSizeToCacheInBytes: 24 * 1024 * 1024,
        // Pages redirects /index.html to /. Safari rejects redirected worker responses
        // for navigations. Use the same non-redirecting URL for install and offline routing.
        modifyURLPrefix: { "index.html": "/" },
        navigateFallback: "/",
        // Keep agent docs, API requests and the PKCE callback out of the app shell.
        navigateFallbackDenylist: appShellExclusions,
        // The runtime caches are the notes renderer's WASM and the replication chunks, same-origin and content-hashed.
        // Everything else outside the precache is not intercepted, so API and cross-origin traffic
        // (api.tinycloud.chat, the TinyCloud nodes, OpenKey, RedPill, Google, Fireflies …) always goes
        // straight to the network, never to a cache.
        runtimeCaching: [
          {
            urlPattern: ({ sameOrigin, url }) =>
              sameOrigin && /\/assets\/(?:kv-storage|replica|profile-gate)[^/]*\.js$/.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "exo-replication-chunks",
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 8 },
            },
          },
          {
            urlPattern: ({ sameOrigin, url }) =>
              sameOrigin && /\/franken_markdown_bg[^/]*\.wasm$/.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "exo-notes-renderer-wasm",
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 2 },
            },
          },
        ],
        cleanupOutdatedCaches: true,
        // The first install takes control at once (so the next offline launch works); an UPDATE
        // waits (skipWaiting: false) until the page asks for it — see src/lib/pwa.ts.
        clientsClaim: true,
        skipWaiting: false,
      },
    }),
    callPromptPage(),
  ],
  resolve: {
    alias: {
      // Linked SDK modules still need the app's installed browser-global polyfills. `vite dev` takes the ESM build
      // (`import` condition): it pre-bundles the CommonJS one with the plugin's own shim-import banner, which imports
      // itself and throws "Cannot access '__vite__cjsImport0_vitePluginNodePolyfills_shims_buffer' before
      // initialization" on load. Builds keep the CommonJS one: the ESM one adds a third Buffer copy to the entry chunk.
      "vite-plugin-node-polyfills/shims/buffer": resolveShim("vite-plugin-node-polyfills/shims/buffer", command),
      "vite-plugin-node-polyfills/shims/global": resolveShim("vite-plugin-node-polyfills/shims/global", command),
      "vite-plugin-node-polyfills/shims/process": resolveShim("vite-plugin-node-polyfills/shims/process", command),
      // @tinycloud/replica/profile-gate (pulled in by web-sdk/replica) imports Node's fs/promises at
      // top level; the polyfill plugin only shims `fs`, which breaks the build. See the stub.
      "fs/promises": path.resolve(rootDir, "./src/lib/replication/nodeFsPromisesStub.ts"),
      // Redirect @tinycloud/node-sdk/core → @tinycloud/web-sdk in the browser
      // bundle. agentDelegation.ts imports serializeDelegation from node-sdk/core
      // (to avoid web-sdk's HTMLElement at test load time), but node-sdk/core
      // bundles Node.js file-system code (existsSync, path.join) that can't work
      // in a Vite browser build. web-sdk re-exports serializeDelegation without
      // the Node.js deps, so it's the right target for the browser build.
      // In bun test (where HTMLElement is absent) this alias does NOT apply, so
      // tests continue using node-sdk/core as intended.
      "@tinycloud/node-sdk/core": "@tinycloud/web-sdk",
      "@": path.resolve(rootDir, "./src"),
    },
  },
  optimizeDeps: {
    exclude: ["@tinycloud/web-sdk"],
  },
  worker: {
    format: "es",
    plugins: () => [sdkWasmAsset({ worker: true })],
  },
  build: {
    rollupOptions: {
      // The app. The desktop app's tile page (CALL_PROMPT_PAGE above, which shares only the Tauri core chunk) is an
      // input only for a desktop build: the Tauri CLI sets TAURI_ENV_PLATFORM for beforeBuildCommand, and the web
      // and phone builds never do, so their dist has no tile page and the web Pages deploy never serves it.
      input: {
        index: path.resolve(rootDir, "index.html"),
        ...(process.env.TAURI_ENV_PLATFORM ? { "call-prompt": path.resolve(rootDir, CALL_PROMPT_PAGE) } : {}),
      },
      output: {
        // The Tauri window API is reached only from the desktop app's recording title (a lazy import).
        // Naming its chunk lets the web PWA precache leave it out (globIgnores below). core and event
        // are shared with code the web can load, so they get their own chunk rather than being pulled in.
        manualChunks: (id) => {
          const tauri = /node_modules\/@tauri-apps\/api\/(\w+)\.js$/.exec(id)?.[1];
          if (tauri === "window" || tauri === "image" || tauri === "dpi") return "tauri-window";
          if (tauri === "core" || tauri === "event") return "tauri-core";
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5186,
    proxy: voiceprints ? {
      "^/models/titanet-large\\.onnx\\.part[0-3]$": {
        target: TITANET_MODEL_SOURCE,
        changeOrigin: true,
        followRedirects: true,
        rewrite: (url) => url.slice("/models".length),
        bypass: (request) => {
          delete request.headers.cookie;
          delete request.headers.authorization;
        },
      },
    } : undefined,
    allowedHosts: true,
    ...(fs.existsSync("./localhost.pem") && {
      https: {
        key: fs.readFileSync("./localhost-key.pem"),
        cert: fs.readFileSync("./localhost.pem"),
      },
    }),
  },
  });
});
