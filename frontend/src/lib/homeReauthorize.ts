// Connectors asks for its set by signing in again in the page, on a SEPARATE TinyCloudWeb: the web sign-in grant plus
// every set the session has or this device used, plus the one asked for, in one OpenKey approval. The live session is
// not touched until the new one is approved, covers everything asked, and is verified, because the SDK's sign-in clears
// its own instance (services, vault, runtime grants) before it asks for the signature, and clears a persisted session
// it would not reuse.
import {
  BrowserSessionStorage,
  composeManifestRequest,
  type ISessionStorage,
  type Manifest,
  type PermissionEntry,
  type PersistedSessionData,
  type TinyCloudWeb,
} from "@tinycloud/web-sdk";
import { loadRenewalReceipt, saveRenewalReceipt, type ConnectWalletResult, type EIP1193Provider, type TinyCloudWebConfig } from "@tinyboilerplate/client";
import { isSignInCancelled } from "./authErrors";
import { connectorKeyDecryptGrants } from "./connectors/encryptionGrant";
import { composeEntries, homeFeatureCoverageEntries, webSignInManifest, type HomeFeature } from "./homeFeatures";
import { setHomeReauthorizing } from "./homeReauthorizing";
import type { webSignInRenewal } from "./renewalReceipt";
import type { WebSignInPrefetch } from "./webSignInPrefetch";

export interface HomeReauthorizeDeps {
  connect(): Promise<Pick<ConnectWalletResult, "address" | "openkey"> & { web3Provider: EIP1193Provider }>;
  prefetch: WebSignInPrefetch;
  createTcw(provider: EIP1193Provider, config: TinyCloudWebConfig): TinyCloudWeb;
  /** The web app signs through OpenKey's renewal-aware approval transport. */
  renewalSignIn?: typeof webSignInRenewal;
  verify(siwe: string, signature: string): Promise<{ token: string; expiresIn: number }>;
  /** Where the live session is saved; the new one is written there only once verified. */
  sessionStorage?: ISessionStorage;
}

/**
 * The one permission Connectors needs beyond its storage: unlocking what is encrypted to the account. OpenKey lets the
 * owner leave a permission out, and the SDK then returns a session whose signed approval lacks it.
 */
const UNLOCK_SERVICE = "tinycloud.encryption";

type CommitBlocked = "signed-out" | "busy";

export type HomeReauthorizeResult =
  | {
    outcome: "granted";
    tcw: TinyCloudWeb;
    manifest: Manifest;
    verified: { token: string; expiresIn: number };
    openkey: ConnectWalletResult["openkey"];
    /**
     * Put back the session that was saved before this one, when the app does not take it after all. Only this attempt
     * can, and only while nothing later has saved over it; true when it did.
     */
    rollback(): Promise<boolean>;
  }
  | { outcome: "declined" | "failed" | "wrong-account" | "partial" | "partial-folders" | "partial-both" | "partial-history" | CommitBlocked };

// Which attempt saved the persisted session last: a rollback by any other attempt is a no-op.
let commitAttempts = 0;
let lastCommitAttempt = 0;

/**
 * Session storage that hides the saved session and holds the new one until `commit`. Without it, the new instance's
 * sign-in would find the saved session, judge it short of the new grant and clear it before the owner answers.
 * `commit` snapshots what is saved, asks `gate` once more immediately before the first write, and is all or nothing:
 * if a save fails, the snapshot is put back and it throws, so the persisted session matches the one the app keeps.
 */
function stagedSessionStorage(saved: ISessionStorage): {
  storage: ISessionStorage;
  commit(gate: () => CommitBlocked | null): Promise<CommitBlocked | (() => Promise<boolean>)>;
} {
  let staged: Map<string, PersistedSessionData> | null = new Map();
  return {
    storage: {
      save: async (address, session) => { if (staged) staged.set(address, session); else await saved.save(address, session); },
      load: async (address) => (staged ? staged.get(address) ?? null : saved.load(address)),
      clear: async (address) => { if (staged) staged.delete(address); else await saved.clear(address); },
      exists: (address) => (staged ? staged.has(address) : saved.exists(address)),
      isAvailable: () => saved.isAvailable(),
    },
    async commit(gate) {
      const sessions = [...(staged ?? new Map<string, PersistedSessionData>())];
      const before = await Promise.all(sessions.map(([address]) => saved.load(address)));
      const receipts = sessions.map(([address]) => loadRenewalReceipt(address));
      // The snapshot took time: ask again now, with nothing written yet.
      const blocked = gate();
      if (blocked) return blocked;
      const attempt = ++commitAttempts;
      lastCommitAttempt = attempt;
      const restore = async (): Promise<boolean> => {
        if (lastCommitAttempt !== attempt) return false;
        lastCommitAttempt = 0;
        for (const [index, [address]] of sessions.entries()) {
          const previous = before[index];
          await (previous ? saved.save(address, previous) : saved.clear(address)).catch(() => undefined);
          saveRenewalReceipt(address, receipts[index]);
        }
        return true;
      };
      try {
        for (const [address, session] of sessions) {
          await saved.save(address, session);
          saveRenewalReceipt(address, null);
        }
      } catch (caught) {
        await restore();
        throw caught;
      }
      staged = null;
      return restore;
    },
  };
}

/**
 * Sign `address` in again with the web sign-in grant and `features`' sets, plus `extra` for this one sign-in. Only
 * "granted" has changed anything: the new session is kept only when it covers everything asked for, the backend accepts
 * it, and `canCommit` still allows it (the owner is still signed in, and nothing has started that a swap would cut off).
 */
export async function reauthorizeHome(
  deps: HomeReauthorizeDeps,
  input: {
    address: string;
    features: readonly HomeFeature[];
    extra?: readonly PermissionEntry[];
    config: Omit<TinyCloudWebConfig, "manifest" | "sessionStorage" | "siweConfig" | "nonce" | "openkey">;
    canCommit(): CommitBlocked | null;
  },
): Promise<HomeReauthorizeResult> {
  const { prefetch } = deps;
  let next: TinyCloudWeb | null = null;
  setHomeReauthorizing(true);
  try {
    const { address, openkey, web3Provider } = await deps.connect();
    // Another account in OpenKey would sign in as someone else: refuse before anything is signed.
    if (address.toLowerCase() !== input.address.toLowerCase()) return { outcome: "wrong-account" };
    const signIn = webSignInManifest(await prefetch.manifest(), input.features, address);
    const extra = input.extra ?? [];
    const manifest = extra.length > 0 ? { ...signIn, permissions: [...signIn.permissions ?? [], ...extra] } as Manifest : signIn;
    const renewal = deps.renewalSignIn?.(openkey, manifest);
    const nonce = await prefetch.nonceForSigning(address);
    const saved = deps.sessionStorage ?? new BrowserSessionStorage();
    const staged = stagedSessionStorage(saved);
    const created = deps.createTcw(prefetch.guardSigning(web3Provider), {
      ...input.config,
      ...renewal?.config,
      manifest,
      sessionStorage: staged.storage,
      siweConfig: { nonce },
    });
    next = created;
    const session = await created.signIn(renewal ? undefined : { nonce });
    // An approval of less than was asked (the base, or some of the sets) is not kept.
    const asked = composeManifestRequest([manifest], { includeAccountRegistryPermissions: false }).resources as PermissionEntry[];
    if (!created.hasPermissions(asked)) {
      // Everything else covered and only unlock permissions left out is its own answer, so the owner is told which:
      // the bot-history key (and what was added with it), the master grant alone, the per-secret folders alone, or both.
      const historyAsks = [...homeFeatureCoverageEntries("botHistory", address), ...composeEntries(extra)];
      const isHistory = (entry: PermissionEntry) => historyAsks.some((ask) =>
        ask.service === entry.service && ask.path === entry.path && entry.actions.every((action) => ask.actions.includes(action)));
      const historyEntries = asked.filter(isHistory);
      const rest = asked.filter((entry) => !isHistory(entry));
      if (historyEntries.length > 0 && !created.hasPermissions(historyEntries) && created.hasPermissions(rest)) {
        created.cleanup();
        return { outcome: "partial-history" };
      }
      const folderPaths = new Set(connectorKeyDecryptGrants(address).map((grant) => grant.path));
      const folderEntries = rest.filter((entry) => entry.service === UNLOCK_SERVICE && folderPaths.has(entry.path));
      const masterEntries = rest.filter((entry) => entry.service === UNLOCK_SERVICE && !folderPaths.has(entry.path));
      const leftOutUnlock = created.hasPermissions(asked.filter((entry) => entry.service !== UNLOCK_SERVICE));
      const leftOutFolders = leftOutUnlock && folderEntries.length > 0 && !created.hasPermissions(folderEntries);
      const leftOutMaster = leftOutUnlock && masterEntries.length > 0 && !created.hasPermissions(masterEntries);
      created.cleanup();
      if (leftOutFolders) return { outcome: leftOutMaster ? "partial-both" : "partial-folders" };
      return { outcome: leftOutUnlock ? "partial" : "failed" };
    }
    const verified = await deps.verify(session.siwe, session.signature);
    // Asked before the snapshot of what is saved and again after it, immediately before anything is written.
    const early = input.canCommit();
    const committed = early ?? await staged.commit(input.canCommit);
    if (typeof committed === "string") {
      created.cleanup();
      return { outcome: committed };
    }
    prefetch.complete();
    await renewal?.admit(created, address, saved);
    return { outcome: "granted", tcw: created, manifest, verified, openkey, rollback: committed };
  } catch (caught) {
    next?.cleanup();
    return { outcome: isSignInCancelled(caught) ? "declined" : "failed" };
  } finally {
    prefetch.cancel();
    setHomeReauthorizing(false);
  }
}
