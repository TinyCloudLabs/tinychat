import { invoke } from "@tauri-apps/api/core";

export interface LocalNodeDesktopStatus {
  readonly installed: boolean;
  readonly running: boolean;
  readonly url: string | null;
  readonly nodeDid: string | null;
  readonly lanUrl: string | null;
  readonly remoteUrl: string | null;
  readonly error: string | null;
}

export type LocalNodeAction = "start" | "stop" | "restart";

export interface LocalNodeDesktopClient {
  getStatus(): Promise<LocalNodeDesktopStatus>;
  control(action: LocalNodeAction): Promise<LocalNodeDesktopStatus>;
}

export interface DesktopLocalNodeSignInHints {
  localNodeUrl?: string;
  localLinkName?: string;
  expectedNodeDid?: string;
}

const DNS_LABEL_RE = /^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])?$/;
const LOCAL_NODE_HINT_TIMEOUT_MS = 500;

export function isDesktopTauri(): boolean {
  return typeof globalThis === "object" && globalThis !== null && "__TAURI_INTERNALS__" in globalThis;
}

export function createLocalNodeDesktopClient(): LocalNodeDesktopClient | null {
  if (!isDesktopTauri()) return null;
  return {
    getStatus: () => invoke<LocalNodeDesktopStatus>("local_node_status"),
    control: (action: LocalNodeAction) => invoke<LocalNodeDesktopStatus>("local_node_control", { action }),
  };
}

/** Extract the single-label subdomain from a `*.local.tinycloud.link` or `*.tinycloud.link` URL. */
export function extractLocalLinkName(url?: string | null): string | undefined {
  if (!url) return undefined;
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const suffix of [".local.tinycloud.link", ".tinycloud.link"]) {
      if (host.endsWith(suffix)) {
        const label = host.slice(0, host.length - suffix.length);
        return DNS_LABEL_RE.test(label) ? label : undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function resolveDesktopLocalNodeSignInHints(
  client: LocalNodeDesktopClient | null = createLocalNodeDesktopClient(),
): Promise<DesktopLocalNodeSignInHints> {
  if (!client) return {};
  try {
    const status = await Promise.race<LocalNodeDesktopStatus | null>([
      client.getStatus(),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), LOCAL_NODE_HINT_TIMEOUT_MS);
      }),
    ]);
    if (!status || !status.installed || !status.running || !status.url) {
      return {};
    }
    const localLinkName = extractLocalLinkName(status.lanUrl ?? status.remoteUrl);
    return {
      localNodeUrl: status.url,
      ...(status.nodeDid ? { expectedNodeDid: status.nodeDid } : {}),
      ...(localLinkName ? { localLinkName } : {}),
    };
  } catch {
    return {};
  }
}
