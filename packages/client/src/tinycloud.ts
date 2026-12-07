import { TinyCloudWeb, BrowserSessionStorage } from "@tinycloud/web-sdk";
import { WEB_SIGN_IN_WINDOW_MS } from "@tinyboilerplate/core";
import type {
  ClientSession,
  ComposedManifestRequest,
  Config as TinyCloudWebSdkConfig,
  Manifest,
  SessionRestoreResult,
  SiweConfig,
} from "@tinycloud/web-sdk";
import type { ISessionStorage, PersistedSessionData } from "@tinycloud/web-sdk";
import type { EIP1193Provider } from "./openkey.js";
import { withSpaceCapabilitiesRead } from "./manifest.js";

// ── Configuration ────────────────────────────────────────────────────

/**
 * TC-3547: the host's callback for errors while the SDK publishes the owner's registry record. It is handed to the SDK as
 * the `Config` field of the same name.
 */
export interface RegistryPublishHooks {
  onRegistryPublishError?: (error: unknown) => void;
}

export interface TinyCloudWebConfig {
  tinycloudHosts?: string[];
  tinycloudRegistryUrl?: string | null;
  newUserHost?: string | null;
  autoCreateSpace?: boolean;
  siweConfig?: SiweConfig;
  /** Explicit SIWE authority when the app is served from a development URL. */
  domain?: string;
  /**
   * Manifest driving the SIWE recap at sign-in. If `capabilityRequest`
   * is present, it takes precedence and is signed directly.
   */
  manifest?: Manifest;
  /** Pre-composed manifest request that may include app and delegate manifests. */
  capabilityRequest?: ComposedManifestRequest;
  /** Account registry permissions are disabled for Home sessions. */
  includeAccountRegistryPermissions?: false;
  /**
   * Session storage backend. Defaults to BrowserSessionStorage (localStorage);
   * the Exo native app passes the OpenKey secure-store adapter so the session
   * key never touches web storage.
   */
  sessionStorage?: ISessionStorage;
  /** Panel layout: "native" inside the phone and desktop apps. Default "web". */
  uiPlatform?: "native" | "web";
  /** SIWE nonce override. If set, `siweConfig.nonce` still wins inside the SDK. */
  nonce?: string;
  /** Lifetime of the draft sign-in grant. Defaults to WEB_SIGN_IN_WINDOW_MS (30 days; TC-4601). */
  sessionExpirationMs?: number;
  /**
   * Optional local KV replication. Omit it (the default) and the SDK config is
   * exactly what it was before replication existed: the key is not present.
   * Only the web flag in frontend/src/lib/replication sets it. When supplied for
   * a browser SIWE/CACAO grant (which cannot back a replica), the replica
   * controller stops itself on the first grant refusal instead of retrying.
   */
  replication?: TinyCloudWebSdkConfig["replication"];
  /**
   * Sign in through OpenKey's `authorizeTinyCloud` instead of the provider's `personal_sign`. The SIWE nonce then
   * comes from `nonce` alone: the SDK refuses per-call SIWE overrides on this path.
   */
  openkey?: TinyCloudWebSdkConfig["openkey"];
  /** Omit it and the SDK config is exactly what it was before: the keys are not present. */
  registryPublish?: RegistryPublishHooks;
  /**
   * Called with the client when the SDK reports `account.setup.pending` at the end of a sign-in: the owner has no
   * account record and the SDK can offer setup. Subscribing also keeps the SDK's own setup toast from showing, so the
   * host's notice is the only prompt. Only `createTinyCloudWeb` (and so `createAndSignIn`) subscribes; a restore never
   * sets an account up. Omit it and nothing is subscribed.
   */
  onAccountSetupPending?: (client: TinyCloudWeb) => void;
}

export interface RestoreTinyCloudWebSessionResult {
  tcw: TinyCloudWeb | null;
  status: SessionRestoreResult["status"];
  session?: ClientSession;
  error?: Error;
}

// ── TinyCloudWeb Instance ────────────────────────────────────────────

/**
 * Create a TinyCloudWeb instance with BrowserSessionStorage for session persistence.
 */
export function createTinyCloudWeb(
  web3Provider: EIP1193Provider,
  config?: TinyCloudWebConfig,
): TinyCloudWeb {
  const manifest = config?.manifest ? withSpaceCapabilitiesRead(config.manifest) : config?.capabilityRequest?.manifests;
  const tcwConfig: TinyCloudWebSdkConfig = {
    provider: web3Provider,
    tinycloudHosts: config?.tinycloudHosts,
    tinycloudRegistryUrl: config?.tinycloudRegistryUrl,
    newUserHost: config?.newUserHost,
    autoCreateSpace: config?.autoCreateSpace ?? true,
    sessionStorage: config?.sessionStorage ?? new BrowserSessionStorage(),
    sessionExpirationMs: config?.sessionExpirationMs ?? WEB_SIGN_IN_WINDOW_MS,
    nonce: config?.nonce,
    siweConfig: config?.siweConfig,
    ...(config?.domain ? { domain: config.domain } : {}),
    manifest,
    capabilityRequest: config?.capabilityRequest,
    includeAccountRegistryPermissions: false,
    // The app owns the floating button (Settings toggle); the SDK default shows it.
    ui: { button: false, platform: config?.uiPlatform ?? "web" },
    ...(config?.replication ? { replication: config.replication } : {}),
    ...(config?.openkey ? { openkey: config.openkey } : {}),
    ...(config?.registryPublish ?? {}),
    autoBootstrapAccount: false,
  };

  const tcw = new TinyCloudWeb(tcwConfig);
  const onPending = config?.onAccountSetupPending;
  if (onPending) tcw.on("account.setup.pending", () => onPending(tcw));
  return tcw;
}

/**
 * Create a TinyCloudWeb instance and sign in.
 *
 * Accepts an optional `nonce` to pass through to the SDK's SIWE message
 * construction, and optional manifest/capability request inputs that drive
 * the session's granted capabilities. The SDK's `signIn()` returns a `ClientSession`
 * containing the signed SIWE message and signature.
 */
export async function createAndSignIn(
  web3Provider: EIP1193Provider,
  config?: TinyCloudWebConfig & { address?: string },
): Promise<{ tcw: TinyCloudWeb; session: ClientSession }> {
  const siweConfig = config?.nonce
    ? { ...config?.siweConfig, nonce: config.nonce }
    : config?.siweConfig;
  const tcw = createTinyCloudWeb(web3Provider, { ...config, siweConfig });
  try {
    if (config?.nonce) {
      await tcw.clearPersistedSession(config.address);
    }
    const session = await tcw.signIn(config?.nonce && !config.openkey ? { nonce: config.nonce } : undefined);
    return { tcw, session };
  } catch (error) {
    tcw.cleanup();
    throw error;
  }
}

/** Matched by `code` in frontend/src/lib/sessionRestore.ts. */
export const RESTORED_SESSION_MISSING_SPACE_CODE = "restored-session-missing-space";

export class RestoredSessionMissingSpaceError extends Error {
  readonly code = RESTORED_SESSION_MISSING_SPACE_CODE;

  constructor() {
    super(
      "Restored TinyCloud session has no spaceId: the SDK reported none and the persisted session has none",
    );
    this.name = "RestoredSessionMissingSpaceError";
  }
}

type RestoreStorage = ISessionStorage & Partial<Pick<BrowserSessionStorage, "isSignedOut">>;

interface RecordingStorage {
  storage: RestoreStorage;
  /** Start capturing; returns the record the SDK loaded while capturing. */
  capture: <T>(run: () => Promise<T>) => Promise<{ value: T; record: PersistedSessionData | null }>;
}

/**
 * Proxies the session storage so the exact record the SDK's restore consumes
 * can be read back, instead of reading storage a second time (which could see
 * a different record than the one the SDK installed).
 */
function recordRestoredSession(storage: RestoreStorage): RecordingStorage {
  let capturing = false;
  let record: PersistedSessionData | null = null;

  const proxy = new Proxy(storage, {
    get(target, prop) {
      const member = Reflect.get(target, prop, target);
      if (typeof member !== "function" || prop === "constructor") return member;
      if (prop === "load") {
        return async (address: string) => {
          const data = (await member.call(target, address)) as PersistedSessionData | null;
          if (capturing) record = data;
          return data;
        };
      }
      if (prop === "loadWithStatus" || prop === "loadRenewalCandidate") {
        return async (address: string) => {
          const result = await member.call(target, address);
          if (capturing) record = result?.status === "loaded" || result?.status === "renewal-candidate" ? result.data : null;
          return result;
        };
      }
      return member.bind(target);
    },
  });

  return {
    storage: proxy,
    capture: async (run) => {
      capturing = true;
      record = null;
      try {
        const value = await run();
        return { value, record };
      } finally {
        capturing = false;
        record = null;
      }
    },
  };
}

/**
 * @tinycloud/web-sdk 3.1.0 (still, as in 2.11.0) restores a session without an auth instance into
 * `_restoredTcSession`, but its `spaceId` getter only reads the auth instance,
 * so a restored `tcw.spaceId` is undefined. Fall back to the space of the very
 * record the SDK restored from, and fail the restore when it has none. To be
 * reported upstream; remove once the SDK's getter reads the restored session.
 */
function exposeRestoredSpaceId(tcw: TinyCloudWeb, restored: PersistedSessionData | null): void {
  if (tcw.spaceId) return;

  const restoredSpaceId = restored?.tinycloudSession?.spaceId;
  if (!restoredSpaceId) {
    const error = new RestoredSessionMissingSpaceError();
    console.error("[tinycloud] restore failed:", error.message);
    throw error;
  }

  Object.defineProperty(tcw, "spaceId", {
    configurable: true,
    get: () => Reflect.get(Object.getPrototypeOf(tcw), "spaceId", tcw) ?? restoredSpaceId,
  });
}

/**
 * Restore a TinyCloudWeb session from the configured session storage (browser
 * localStorage by default; the Exo native app's secure-store adapter when
 * `sessionStorage` is given). `provider` lets the native app attach a
 * read-only EIP-1193 stub so `tcw.session()` and `spaceId` are populated
 * without any wallet-signing surface.
 */
export async function restoreTinyCloudWebSession(
  address: string,
  config?: TinyCloudWebConfig & { provider?: EIP1193Provider; renewalLeaseAuthorization?: string },
): Promise<RestoreTinyCloudWebSessionResult> {
  const manifest = config?.manifest ? withSpaceCapabilitiesRead(config.manifest) : config?.capabilityRequest?.manifests;
  const recording = recordRestoredSession(config?.sessionStorage ?? new BrowserSessionStorage());
  const tcwConfig: TinyCloudWebSdkConfig = {
    tinycloudHosts: config?.tinycloudHosts,
    tinycloudRegistryUrl: config?.tinycloudRegistryUrl,
    newUserHost: null,
    autoCreateSpace: config?.autoCreateSpace ?? false,
    sessionStorage: recording.storage,
    nonce: config?.nonce,
    siweConfig: config?.siweConfig,
    manifest,
    capabilityRequest: config?.capabilityRequest,
    includeAccountRegistryPermissions: false,
    // The app owns the floating button (Settings toggle); the SDK default shows it.
    ui: { button: false, platform: config?.uiPlatform ?? "web" },
    ...(config?.replication ? { replication: config.replication } : {}),
    ...(config?.registryPublish ?? {}),
    // A restore never sets up an account, whatever page it runs on (as createTinyCloudWeb). Details: TC-3019
    autoBootstrapAccount: false,
  };

  if (config?.provider) {
    tcwConfig.provider = config.provider;
  }

  const tcw = new TinyCloudWeb(tcwConfig);

  try {
    const { value: result, record } = await recording.capture(() => config?.renewalLeaseAuthorization !== undefined
      ? tcw.restoreSessionWithRenewal(config.renewalLeaseAuthorization, address)
      : tcw.restoreSession(address));
    if (result.status === "restored") {
      // Custom storage without isSignedOut has no persisted fence to recheck. Details: TC-2872
      if (!record || recording.storage.isSignedOut?.(address, record.signature)) {
        tcw.cleanup();
        return { tcw: null, status: "missing" };
      }
      exposeRestoredSpaceId(tcw, record);
      return { tcw, status: result.status, session: result.session };
    }

    tcw.cleanup();
    return { tcw: null, status: result.status, error: result.error };
  } catch (err) {
    tcw.cleanup();
    return {
      tcw: null,
      status: "restore-failed",
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}
