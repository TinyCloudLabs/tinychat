import { describe, expect, it } from "bun:test";
import { openkeyPasskeysSupported } from "./openkeyPasskeys";

const webEnv = {
  hasTauriInternals: false,
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
  electronVersion: "",
  hasPublicKeyCredential: true,
  hasCredentialsGet: true,
};

describe("openkeyPasskeysSupported", () => {
  it("returns true in a standard WebAuthn-capable browser", () => {
    expect(openkeyPasskeysSupported(webEnv)).toBe(true);
  });

  it("returns false in Tauri desktop shells", () => {
    expect(openkeyPasskeysSupported({ ...webEnv, hasTauriInternals: true })).toBe(false);
  });

  it("returns false in Electron runtimes via userAgent or process.versions.electron", () => {
    expect(openkeyPasskeysSupported({
      ...webEnv,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Electron/33.2.0 Safari/537.36",
    })).toBe(false);
    expect(openkeyPasskeysSupported({ ...webEnv, electronVersion: "33.2.0" })).toBe(false);
  });

  it("returns false when WebAuthn APIs are missing", () => {
    expect(openkeyPasskeysSupported({ ...webEnv, hasPublicKeyCredential: false })).toBe(false);
    expect(openkeyPasskeysSupported({ ...webEnv, hasCredentialsGet: false })).toBe(false);
  });
});
