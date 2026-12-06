// TrustBot's non-secret runtime settings (TC-4558): `trustbot/v1/config.json` in the owner's space. It holds which
// model provider TrustBot uses, what happens while the owner's computer is offline, and which local folders and
// tools a local runner may use. It never holds an API key or token: parsing keeps only the fields below.
//
// Defaults (decided for MVP v1):
// - Local models default to waiting for the device when it is offline; the owner's own cloud provider defaults to
//   TinyCloud's hosted confidential model with TinyCloud's default model and credits. Keys never leave the device.
// - Local tools are a folder allowlist plus a curated set of read-only and workspace tools. No arbitrary shell.
// - Credential stores, key folders, browser profiles and TinyCloud's own key and session files are always denied.

export const TRUSTBOT_CONFIG_PATH = "trustbot/v1/config.json";

/** Model providers, matching the bots gateway's (bots/src/providers/types.ts). */
export const TRUSTBOT_PROVIDER_KINDS = [
  "tinycloud-hosted",
  "anthropic",
  "google-gemini",
  "openai",
  "openrouter",
  "local-ollama",
  "local-openai-compat",
] as const;
export type TrustbotProviderKind = (typeof TRUSTBOT_PROVIDER_KINDS)[number];

/** Local servers offered by name; all but Ollama speak the OpenAI-compatible API. */
export const LOCAL_PRESETS = ["ollama", "mlx", "llama-cpp", "lm-studio", "local-openai-compat"] as const;
export type LocalPreset = (typeof LOCAL_PRESETS)[number];

/** Where inference runs, as the owner is told: on the device, in TinyCloud's TEE, or at the owner's own cloud provider. */
export type PrivacyRegime = "local" | "tee" | "byo-cloud";

export type OfflineFallback = "wait-for-device" | "tinycloud-tee";

export interface TrustbotProvider {
  kind: TrustbotProviderKind;
  /** The named local server, for local kinds. */
  preset?: LocalPreset;
  /** The model id; absent for TinyCloud's own. */
  model?: string;
  /** Local kinds only: a loopback URL. */
  baseUrl?: string;
}

/** Curated local tools in v1: reading inside allowed folders, and writing only inside them. */
export const CURATED_LOCAL_TOOLS_V1 = ["list_folder", "read_file", "search_files", "write_workspace_file"] as const;
export type CuratedLocalTool = (typeof CURATED_LOCAL_TOOLS_V1)[number];

export interface LocalScope {
  /** Absolute folders the owner chose. Empty: no local file access. */
  allowedFolders: string[];
  tools: CuratedLocalTool[];
  /** Always false in v1; parsing forces it. */
  arbitraryShell: false;
}

export interface TrustbotConfigV1 {
  version: 1;
  provider: TrustbotProvider;
  offlineFallback: OfflineFallback;
  localScope: LocalScope;
}

const LOCAL_KINDS: readonly TrustbotProviderKind[] = ["local-ollama", "local-openai-compat"];
const LOCAL_ALIASES: readonly string[] = [...LOCAL_KINDS, ...LOCAL_PRESETS];

export function isTrustbotProviderKind(value: unknown): value is TrustbotProviderKind {
  return typeof value === "string" && (TRUSTBOT_PROVIDER_KINDS as readonly string[]).includes(value);
}

export function isLocalProvider(provider: TrustbotProviderKind | LocalPreset): boolean {
  return LOCAL_ALIASES.includes(provider);
}

export function privacyRegimeFor(provider: TrustbotProviderKind | LocalPreset): PrivacyRegime {
  if (isLocalProvider(provider)) return "local";
  return provider === "tinycloud-hosted" ? "tee" : "byo-cloud";
}

/**
 * The offline default for a provider: a local model waits for the device (nothing leaves it unless the owner turns
 * fallback on); the owner's own cloud provider, and TinyCloud's, fall back to TinyCloud's confidential model.
 */
export function offlineFallbackDefaultFor(provider: TrustbotProviderKind | LocalPreset): OfflineFallback {
  return isLocalProvider(provider) ? "wait-for-device" : "tinycloud-tee";
}

/** The provider kind a local preset runs as. */
export function localPresetKind(preset: LocalPreset): TrustbotProviderKind {
  return preset === "ollama" ? "local-ollama" : "local-openai-compat";
}

/** Where each local server listens by default. */
export const LOCAL_PRESET_URLS: Record<LocalPreset, string> = {
  ollama: "http://127.0.0.1:11434",
  mlx: "http://127.0.0.1:8080",
  "llama-cpp": "http://127.0.0.1:8080",
  "lm-studio": "http://127.0.0.1:1234",
  "local-openai-compat": "http://127.0.0.1:8080",
};

export function defaultLocalScope(): LocalScope {
  return { allowedFolders: [], tools: [...CURATED_LOCAL_TOOLS_V1], arbitraryShell: false };
}

export function defaultTrustbotConfig(): TrustbotConfigV1 {
  return {
    version: 1,
    provider: { kind: "tinycloud-hosted" },
    offlineFallback: offlineFallbackDefaultFor("tinycloud-hosted"),
    localScope: defaultLocalScope(),
  };
}

/** A loopback URL (127.0.0.0/8 or [::1], http or https, no credentials, query or fragment), normalised; else null. */
export function loopbackUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const v4 = /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(url.hostname);
  if (!v4 && url.hostname !== "[::1]") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Switches provider. Moving to another regime resets the offline setting to that regime's default; staying in the
 * same one keeps the owner's choice.
 */
export function withProvider(config: TrustbotConfigV1, provider: TrustbotProvider): TrustbotConfigV1 {
  const sameRegime = privacyRegimeFor(config.provider.kind) === privacyRegimeFor(provider.kind);
  return {
    ...config,
    provider: { ...provider },
    offlineFallback: sameRegime ? config.offlineFallback : offlineFallbackDefaultFor(provider.kind),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;
}

function parseProvider(raw: unknown): TrustbotProvider {
  if (!record(raw) || !isTrustbotProviderKind(raw.kind)) return { kind: "tinycloud-hosted" };
  const provider: TrustbotProvider = { kind: raw.kind };
  if (raw.kind === "tinycloud-hosted") return provider;
  const model = text(raw.model, 200);
  if (model) provider.model = model;
  if (LOCAL_KINDS.includes(raw.kind)) {
    if (typeof raw.preset === "string" && (LOCAL_PRESETS as readonly string[]).includes(raw.preset)) provider.preset = raw.preset as LocalPreset;
    const baseUrl = typeof raw.baseUrl === "string" ? loopbackUrl(raw.baseUrl) : null;
    if (baseUrl) provider.baseUrl = baseUrl;
  }
  return provider;
}

/**
 * Reads a stored config, keeping only known fields (so nothing secret is carried along) and falling back to the
 * defaults for anything missing or malformed. `arbitraryShell` is always false.
 */
export function parseTrustbotConfig(raw: unknown): TrustbotConfigV1 {
  const value = record(raw) && raw.version === 1 ? raw : {};
  const provider = parseProvider(value.provider);
  const offlineFallback = value.offlineFallback === "wait-for-device" || value.offlineFallback === "tinycloud-tee"
    ? value.offlineFallback
    : offlineFallbackDefaultFor(provider.kind);
  const scope = record(value.localScope) ? value.localScope : {};
  const folders = Array.isArray(scope.allowedFolders)
    ? scope.allowedFolders.flatMap((folder) => {
      const path = text(folder, 1024);
      return path && isAbsolutePath(path) && !isSensitivePath(path) ? [path] : [];
    }).slice(0, 50)
    : [];
  const tools = Array.isArray(scope.tools)
    ? CURATED_LOCAL_TOOLS_V1.filter((tool) => (scope.tools as unknown[]).includes(tool))
    : [...CURATED_LOCAL_TOOLS_V1];
  return { version: 1, provider, offlineFallback, localScope: { allowedFolders: folders, tools, arbitraryShell: false } };
}

// ── Local path boundary ─────────────────────────────────────────────

/** Home-relative folders that are always denied, whatever the allowlist says. */
export const SENSITIVE_HOME_DIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".config",
  ".mozilla",
  ".local/share/keyrings",
  ".password-store",
  ".docker",
  ".kube",
  "Library/Keychains",
  "Library/Cookies",
  "Library/Safari",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Firefox",
  "Library/Application Support/Arc",
  "AppData/Local/Google/Chrome/User Data",
  "AppData/Local/Microsoft/Edge/User Data",
  "AppData/Local/BraveSoftware",
  "AppData/Roaming/Mozilla",
  "AppData/Local/Microsoft/Credentials",
  "AppData/Roaming/Microsoft/Credentials",
  "AppData/Roaming/Microsoft/Protect",
] as const;

/** System credential stores, always denied. */
export const SENSITIVE_SYSTEM_DIRS = ["/Library/Keychains", "/etc/ssh", "/var/db/sudo"] as const;

/** TinyCloud's own key and session files, denied by name wherever they are. */
export const SENSITIVE_FILE_NAMES = ["key.json", "session.json"] as const;

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * The path as lower-case `/`-separated segments with `.` and `..` resolved, `~` expanded to `home`, and a Windows
 * drive letter kept as the first segment. Lower case because macOS and Windows file systems ignore case.
 */
function segments(path: string, home: string): string[] {
  let value = path.replace(/\\/g, "/");
  if (value === "~" || value.startsWith("~/")) value = `${home.replace(/\\/g, "/")}${value.slice(1)}`;
  const out: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part.toLowerCase());
  }
  return out;
}

function within(path: string[], dir: string[]): boolean {
  return dir.length > 0 && dir.length <= path.length && dir.every((part, index) => path[index] === part);
}

/**
 * Whether a local path is always denied: inside a credential, key or browser-profile folder (under `home`, or any
 * user's home), or named key.json or session.json. `home` defaults to `~`, so a `~/...` path is checked as given.
 */
export function isSensitivePath(path: string, home = "~"): boolean {
  const parts = segments(path, home);
  const name = parts.at(-1);
  if (name && (SENSITIVE_FILE_NAMES as readonly string[]).includes(name)) return true;
  if (SENSITIVE_SYSTEM_DIRS.some((dir) => within(parts, segments(dir, home)))) return true;
  const homes = [segments(home, home)];
  // Any user's home, so another account's folders are covered too: /Users/<name>, /home/<name>, C:/Users/<name>, /root.
  const userRoot = parts[0] === "users" || parts[0] === "home" ? 1 : /^[a-z]:$/.test(parts[0] ?? "") && parts[1] === "users" ? 2 : -1;
  if (userRoot > 0 && parts.length > userRoot) homes.push(parts.slice(0, userRoot + 1));
  if (parts[0] === "root") homes.push(["root"]);
  return homes.some((base) => SENSITIVE_HOME_DIRS.some((dir) => within(parts, [...base, ...segments(dir, home)])));
}

/** Whether a local tool may touch `path`: inside an allowed folder and never sensitive. */
export function localPathAllowed(path: string, scope: LocalScope, home = "~"): boolean {
  if (!isAbsolutePath(path) || isSensitivePath(path, home)) return false;
  const parts = segments(path, home);
  return scope.allowedFolders.some((folder) => within(parts, segments(folder, home)));
}
