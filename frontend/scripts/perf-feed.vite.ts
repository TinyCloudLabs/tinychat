/**
 * Debug/CI-only Vite build config for the Feed performance fixture (`frontend/dist-perf`).
 * Never invoked by production `vite build` or release mobile/desktop pipelines.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginOption } from "vite";
import appConfig from "../vite.config";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDED_PLUGINS = new Set([
  "tinychat-titanet-model",
  "tinychat-agent-artifacts",
  "tinychat-desktop-ipc-csp",
  "tinychat-preconnect",
  "tinychat-call-prompt-page",
]);

function keepPlugin(plugin: PluginOption): boolean {
  if (!plugin || typeof plugin !== "object" || !("name" in plugin)) return Boolean(plugin);
  const name = String(plugin.name ?? "");
  return !name.startsWith("vite-plugin-pwa") && !EXCLUDED_PLUGINS.has(name);
}

export default async (env: { command: "build" | "serve"; mode: string }) => {
  const resolver = appConfig as unknown as (e: typeof env) => Promise<Record<string, unknown>> | Record<string, unknown>;
  const config = await resolver(env);
  const plugins = ((config.plugins as PluginOption[] | undefined) ?? []).flat().filter(keepPlugin);
  const build = (config.build as Record<string, unknown> | undefined) ?? {};
  const rollupOptions = (build.rollupOptions as Record<string, unknown> | undefined) ?? {};
  return {
    ...config,
    base: "./",
    plugins,
    build: {
      ...build,
      outDir: process.env.PERF_OUT ?? "dist-perf",
      emptyOutDir: true,
      minify: process.env.PERF_MINIFY !== "0",
      sourcemap: false,
      rollupOptions: {
        ...rollupOptions,
        input: { "perf-feed": path.resolve(root, "perf-feed.html") },
      },
    },
  };
};
