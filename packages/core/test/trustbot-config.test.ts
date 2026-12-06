// TC-4558: TrustBot's non-secret runtime settings and the MVP v1 defaults: offline fallback per provider, curated
// local tools with no arbitrary shell, and the always-denied local paths.
import { describe, expect, test } from "bun:test";
import {
  CURATED_LOCAL_TOOLS_V1,
  defaultTrustbotConfig,
  isSensitivePath,
  localPathAllowed,
  loopbackUrl,
  offlineFallbackDefaultFor,
  parseTrustbotConfig,
  privacyRegimeFor,
  TRUSTBOT_CONFIG_PATH,
  TRUSTBOT_PROVIDER_KINDS,
  withProvider,
} from "../src/index";

describe("offline fallback defaults", () => {
  test("local models wait for the device", () => {
    for (const provider of ["ollama", "mlx", "llama-cpp", "lm-studio", "local-openai-compat", "local-ollama"] as const) {
      expect(offlineFallbackDefaultFor(provider)).toBe("wait-for-device");
    }
  });

  test("the owner's own cloud providers, and TinyCloud's, use TinyCloud's confidential model", () => {
    for (const provider of ["anthropic", "openai", "google-gemini", "openrouter", "tinycloud-hosted"] as const) {
      expect(offlineFallbackDefaultFor(provider)).toBe("tinycloud-tee");
    }
  });
});

describe("privacy regimes", () => {
  test("every provider maps to exactly one of the three regimes", () => {
    expect(Object.fromEntries(TRUSTBOT_PROVIDER_KINDS.map((kind) => [kind, privacyRegimeFor(kind)]))).toEqual({
      "tinycloud-hosted": "tee",
      anthropic: "byo-cloud",
      "google-gemini": "byo-cloud",
      openai: "byo-cloud",
      openrouter: "byo-cloud",
      "local-ollama": "local",
      "local-openai-compat": "local",
    });
    expect(privacyRegimeFor("mlx")).toBe("local");
  });
});

describe("default config", () => {
  test("TinyCloud's confidential model, curated local tools, no folders and no arbitrary shell", () => {
    expect(TRUSTBOT_CONFIG_PATH).toBe("trustbot/v1/config.json");
    expect(defaultTrustbotConfig()).toEqual({
      version: 1,
      provider: { kind: "tinycloud-hosted" },
      offlineFallback: "tinycloud-tee",
      localScope: { allowedFolders: [], tools: [...CURATED_LOCAL_TOOLS_V1], arbitraryShell: false },
    });
    expect(CURATED_LOCAL_TOOLS_V1).toEqual(["list_folder", "read_file", "search_files", "write_workspace_file"]);
  });
});

describe("parseTrustbotConfig", () => {
  test("keeps known fields and drops anything else, keys and tokens included", () => {
    const parsed = parseTrustbotConfig({
      version: 1,
      apiKey: "sk-top",
      provider: { kind: "anthropic", model: "claude-x", apiKey: "sk-ant", secret: "s", baseUrl: "http://127.0.0.1:1" },
      offlineFallback: "wait-for-device",
      localScope: { allowedFolders: ["/Users/sam/Projects"], tools: ["read_file", "run_shell"], arbitraryShell: true, shell: "bash" },
    });
    expect(parsed).toEqual({
      version: 1,
      provider: { kind: "anthropic", model: "claude-x" },
      offlineFallback: "wait-for-device",
      localScope: { allowedFolders: ["/Users/sam/Projects"], tools: ["read_file"], arbitraryShell: false },
    });
    expect(JSON.stringify(parsed)).not.toContain("sk-");
  });

  test("anything malformed falls back to the defaults", () => {
    for (const raw of [null, "x", [], { version: 2 }, { version: 1, provider: { kind: "custom-tee" } }]) {
      expect(parseTrustbotConfig(raw)).toEqual(defaultTrustbotConfig());
    }
  });

  test("a missing offline setting takes the provider's default", () => {
    expect(parseTrustbotConfig({ version: 1, provider: { kind: "local-ollama", model: "q" } }).offlineFallback).toBe("wait-for-device");
    expect(parseTrustbotConfig({ version: 1, provider: { kind: "openai", model: "g" } }).offlineFallback).toBe("tinycloud-tee");
  });

  test("a local provider keeps only a loopback base URL", () => {
    expect(parseTrustbotConfig({ version: 1, provider: { kind: "local-ollama", preset: "ollama", baseUrl: "http://127.0.0.1:11434/" } }).provider)
      .toEqual({ kind: "local-ollama", preset: "ollama", baseUrl: "http://127.0.0.1:11434" });
    expect(parseTrustbotConfig({ version: 1, provider: { kind: "local-ollama", baseUrl: "http://192.168.1.4:11434" } }).provider)
      .toEqual({ kind: "local-ollama" });
  });

  test("sensitive or relative folders are dropped from the allowlist", () => {
    const parsed = parseTrustbotConfig({ version: 1, localScope: { allowedFolders: ["/Users/sam/Docs", "~/.ssh", "relative/dir", "/Users/sam/.aws/x"] } });
    expect(parsed.localScope.allowedFolders).toEqual(["/Users/sam/Docs"]);
  });
});

describe("withProvider", () => {
  test("switching regime resets the offline setting to the new default; staying keeps the owner's choice", () => {
    const local = withProvider(defaultTrustbotConfig(), { kind: "local-ollama", preset: "ollama", model: "q" });
    expect(local.offlineFallback).toBe("wait-for-device");
    const optedIn = { ...local, offlineFallback: "tinycloud-tee" as const };
    expect(withProvider(optedIn, { kind: "local-openai-compat", preset: "mlx", model: "m" }).offlineFallback).toBe("tinycloud-tee");
    const byo = withProvider(local, { kind: "anthropic", model: "c" });
    expect(byo.offlineFallback).toBe("tinycloud-tee");
    expect(withProvider(byo, { kind: "tinycloud-hosted" })).toEqual({ ...defaultTrustbotConfig(), provider: { kind: "tinycloud-hosted" } });
  });
});

describe("sensitive paths", () => {
  const home = "/Users/sam";

  test("key folders, credential stores and browser profiles are always denied", () => {
    const denied = [
      "~/.ssh/id_ed25519",
      "/Users/sam/.ssh",
      "/Users/sam/.gnupg/private-keys-v1.d/x.key",
      "/Users/sam/.aws/credentials",
      "/Users/sam/.config/gh/hosts.yml",
      "/home/sam/.config/google-chrome/Default/Cookies",
      "/home/sam/.mozilla/firefox/abc.default/cookies.sqlite",
      "/home/sam/.local/share/keyrings/login.keyring",
      "/Users/sam/Library/Keychains/login.keychain-db",
      "/Library/Keychains/System.keychain",
      "/Users/sam/Library/Application Support/Google/Chrome/Default/Login Data",
      "/Users/sam/Library/Cookies/Cookies.binarycookies",
      "/Users/other/.SSH/id_rsa",
      "/root/.aws/config",
      "C:\\Users\\Sam\\AppData\\Local\\Google\\Chrome\\User Data\\Default",
      "C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Credentials\\x",
      "/Users/sam/Projects/../.ssh/id_rsa",
      "/Users/sam/Projects/app/key.json",
      "/Users/sam/Library/Application Support/xyz.tinycloud.one/session.json",
      "/tmp/KEY.JSON",
    ];
    for (const path of denied) expect([path, isSensitivePath(path, home)]).toEqual([path, true]);
  });

  test("ordinary folders are not", () => {
    for (const path of ["/Users/sam/Projects/app/src/index.ts", "/Users/sam/Documents/notes.md", "/Users/sam/.sshkeys-notes.txt", "/Users/sam/config/app.json"]) {
      expect([path, isSensitivePath(path, home)]).toEqual([path, false]);
    }
  });

  test("a local tool may touch only paths inside an allowed folder and never a denied one", () => {
    const scope = { allowedFolders: ["/Users/sam"], tools: [...CURATED_LOCAL_TOOLS_V1], arbitraryShell: false as const };
    expect(localPathAllowed("/Users/sam/Projects/readme.md", scope, home)).toBe(true);
    expect(localPathAllowed("~/Projects/readme.md", scope, home)).toBe(true);
    expect(localPathAllowed("/Users/sam/.ssh/id_rsa", scope, home)).toBe(false);
    expect(localPathAllowed("/Users/sam/Projects/session.json", scope, home)).toBe(false);
    expect(localPathAllowed("/Users/samantha/file", scope, home)).toBe(false);
    expect(localPathAllowed("/Users/sam/../other/file", scope, home)).toBe(false);
    expect(localPathAllowed("relative/file", scope, home)).toBe(false);
    expect(localPathAllowed("/etc/hosts", { ...scope, allowedFolders: [] }, home)).toBe(false);
  });
});

describe("loopbackUrl", () => {
  test("accepts only 127.0.0.0/8 and [::1]", () => {
    expect(loopbackUrl("http://127.0.0.1:11434/")).toBe("http://127.0.0.1:11434");
    expect(loopbackUrl("http://[::1]:8080/v1")).toBe("http://[::1]:8080/v1");
    for (const raw of ["http://localhost:11434", "http://10.1.1.1", "https://api.openai.com", "http://u:p@127.0.0.1", "http://127.0.0.1/?k=1", "x"]) {
      expect(loopbackUrl(raw)).toBeNull();
    }
  });
});
