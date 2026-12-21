import { checkInAppDesktopUpdate } from "./desktopUpdate";
import type { AppPlatform } from "./platform";
import { checkForWebUpdate } from "./pwa";

export type UpdateCheckOutcome =
  | { readonly status: "up-to-date"; readonly currentVersion?: string }
  | { readonly status: "available"; readonly source: "web" }
  | {
      readonly status: "available";
      readonly source: "desktop";
      readonly version: string;
      readonly tag: string;
      readonly currentVersion?: string;
      readonly canAutoUpdate?: boolean;
      readonly readyToInstall?: boolean;
      readonly recordingBlocked?: boolean;
    }
  | { readonly status: "store" }
  | { readonly status: "error" };

// Match desktop/src-tauri/src/update_check.rs is_beta_channel. Only the
// native result tells us which channel the installed binary checked.
export function desktopUpdateChannel(version: string): "beta" | "stable" {
  return version.includes("-beta.") ? "beta" : "stable";
}

interface DesktopUpdatePayload {
  currentVersion: string;
  latestVersion: string;
  tag: string;
  updateAvailable: boolean;
}

interface UpdateCheckTestOverrides {
  check?: (platform: AppPlatform) => Promise<UpdateCheckOutcome>;
  openRelease?: (tag: string) => Promise<void>;
}

let testOverrides: UpdateCheckTestOverrides | null = null;

export function __setUpdateCheckForTests(overrides: UpdateCheckTestOverrides | null): void {
  testOverrides = overrides;
}

function isDesktopUpdatePayload(value: unknown): value is DesktopUpdatePayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.currentVersion === "string" &&
    typeof record.latestVersion === "string" &&
    typeof record.tag === "string" &&
    typeof record.updateAvailable === "boolean"
  );
}

/** Check for an update on the current platform without ever reloading or interrupting active work. */
export async function checkForUpdate(platform: AppPlatform): Promise<UpdateCheckOutcome> {
  if (testOverrides?.check) return testOverrides.check(platform);

  if (platform === "ios" || platform === "android") {
    return { status: "store" };
  }

  if (platform === "tauri" && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    const inApp = await checkInAppDesktopUpdate();
    if (inApp?.kind === "ready") {
      return {
        status: "available",
        source: "desktop",
        version: inApp.version,
        tag: `exo-desktop@${inApp.version}`,
        canAutoUpdate: true,
        readyToInstall: true,
        recordingBlocked: inApp.recordingBlocked,
      };
    }
    if (inApp?.kind === "available") {
      return {
        status: "available",
        source: "desktop",
        version: inApp.version,
        tag: `exo-desktop@${inApp.version}`,
        currentVersion: inApp.currentVersion,
        canAutoUpdate: true,
        readyToInstall: false,
      };
    }
    if (inApp?.kind === "upToDate" && desktopUpdateChannel(inApp.currentVersion) === "stable") {
      return { status: "up-to-date", currentVersion: inApp.currentVersion };
    }

    try {
      // Lazy import keeps @tauri-apps/api out of the web bundle.
      const { invoke } = await import("@tauri-apps/api/core");
      const result = await invoke<unknown>("check_desktop_update");
      if (!isDesktopUpdatePayload(result)) return { status: "error" };
      if (result.updateAvailable) {
        return {
          status: "available",
          source: "desktop",
          version: result.latestVersion,
          tag: result.tag,
          currentVersion: result.currentVersion,
          canAutoUpdate: false,
        };
      }
      return { status: "up-to-date", currentVersion: result.currentVersion };
    } catch {
      return { status: "error" };
    }
  }

  if (platform === "tauri") {
    return { status: "error" };
  }

  try {
    const result = await checkForWebUpdate();
    if (result === "update_available") return { status: "available", source: "web" };
    if (result === "up_to_date") return { status: "up-to-date" };
    return { status: "error" };
  } catch {
    return { status: "error" };
  }
}

/** Open the validated GitHub release page for a desktop update via the Tauri Rust command. */
export async function openDesktopRelease(tag: string): Promise<void> {
  if (testOverrides?.openRelease) {
    await testOverrides.openRelease(tag);
    return;
  }
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_desktop_release", { tag });
}
