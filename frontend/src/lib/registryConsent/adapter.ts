// TC-3547: the typed seam between TinyChat and the SDK's registry publish. The SDK's own signature prompt (wallet or
// OpenKey) is the owner's consent; this file only calls it and reads the verdict.
import type { OwnerRegistryRecordState, RegistryPublishOutcome, RegistryRepairOutcome } from "@tinycloud/web-sdk";
import { logSession } from "../debugLog";
import { isOwnerDecline } from "../openKeySigner";
import type { StepUpConnect } from "../../apps/stepUp";
import { withOwnerRecordSignature } from "./ownerSignedRecord";
import { finishSetupRegistryPublishEnabled } from "./publishFlag";

const DEFAULT_LOCATION_REGISTRY_URL = "https://registry.tinycloud.xyz";

export type { OwnerRegistryRecordState, RegistryPublishOutcome, RegistryRepairOutcome };

/** Signs the registry record's message (EIP-191) as the session's owner. */
export type OwnerMessageSigner = (message: string) => Promise<string>;

/** The slice of the SDK client this adapter touches. */
export interface RegistryPublishClient {
  /** `signer`, when given, signs the record's message for this one call (web-sdk 3.20.0): a restored wallet cannot. */
  ensureOwnerRegistryRecord(options?: { signer?: OwnerMessageSigner }): Promise<RegistryPublishOutcome>;
  /** The owner's did:pkh. */
  readonly did?: string;
}

const declineWatchers = new Set<() => void>();

/** The SDK's own error hook, and ours, go to the session log. The SDK never fails a sign-in on these. */
export function reportRegistryPublishError(error: unknown): void {
  logSession("registry_publish", "error", error);
  if (isOwnerDecline(error)) for (const declined of declineWatchers) declined();
}

/**
 * Runs `work` (one SDK call that signs the owner's record) and says whether the owner closed or cancelled the approval
 * while it ran. The SDK answers a decline like any failure ("unavailable") and gives the signer's error to its error hook
 * alone, so the hook above is where a decline can be told from a failure.
 */
export async function watchOwnerDecline<T>(work: () => Promise<T>): Promise<{ outcome: T; declined: boolean }> {
  let declined = false;
  const watcher = () => { declined = true; };
  declineWatchers.add(watcher);
  try {
    return { outcome: await work(), declined };
  } finally {
    declineWatchers.delete(watcher);
  }
}

/**
 * Ask the SDK to publish the record. Called as a method (the SDK reads `this`). `signer` is passed only when the caller has
 * one (a restored session, ownerSigner.ts); otherwise the call has no arguments. Never throws: the SDK promises not to,
 * and a throw from anywhere else is logged and reported as "unavailable". With the kill switch off (publishFlag.ts) the
 * SDK is not asked and the answer is "unavailable", which writes nothing.
 */
export async function ensureRegistryRecord(
  tcw: RegistryPublishClient,
  enabled: () => boolean = finishSetupRegistryPublishEnabled,
  signer?: OwnerMessageSigner,
): Promise<RegistryPublishOutcome> {
  if (!enabled()) return "unavailable";
  try {
    return await (signer ? tcw.ensureOwnerRegistryRecord({ signer }) : tcw.ensureOwnerRegistryRecord());
  } catch (error) {
    reportRegistryPublishError(error);
    return "unavailable";
  }
}

type VerdictLookup = (subject: string, options: { registryUrl: string }) => Promise<{ status: string; offline?: true }>;

/**
 * Does the registry hold no record for this owner? Only a genuine "unregistered" answer says yes: unreachable, an unusable
 * record and a cold-outage guess (`offline`) prove nothing, so they answer no and the banner stays away.
 */
export async function readRegistryUnregistered(
  tcw: Pick<RegistryPublishClient, "did"> | null | undefined,
  lookup?: VerdictLookup,
): Promise<boolean> {
  const subject = tcw?.did;
  if (!subject) return false;
  try {
    const verdict = lookup
      ? await lookup(subject, { registryUrl: DEFAULT_LOCATION_REGISTRY_URL })
      : await (async () => {
          const { DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL, lookupOwnerRegistryVerdict } = await import("@tinycloud/sdk-core");
          return lookupOwnerRegistryVerdict(subject, { registryUrl: DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL });
        })();
    return verdict.status === "unregistered" && verdict.offline !== true;
  } catch {
    return false;
  }
}

// Repair of an incomplete record (incident 2026-11-30, publishFlag.ts): the old finish-setup publish wrote a record that
// lists only the `applications` space and no encryption node, so the account's other spaces cannot be reached. The SDK
// reads the record and, only when something is missing, asks the owner to sign the full one in OpenKey (web-sdk 3.19.0).

/** The slice of the SDK client the repair touches. Both methods are absent from an SDK older than 3.19.0. */
export interface RegistryRepairClient {
  inspectOwnerRegistryRecord?(): Promise<OwnerRegistryRecordState>;
  /** `signer`, when given, signs the record's message for this one call: a restored wallet cannot. */
  repairOwnerRegistryRecord?(options?: { signer?: OwnerMessageSigner }): Promise<RegistryRepairOutcome>;
  /** The owner's did:pkh. */
  readonly did?: string;
}

/** What a repair came to: the SDK's answer, or "declined" when the owner closed or cancelled the approval. */
export type RegistryRepairResult = RegistryRepairOutcome | "declined";

/** Whether this SDK can read and repair the record. Without both methods the repair card never shows. */
export function registryRepairSupported(tcw: RegistryRepairClient | null | undefined): boolean {
  return typeof tcw?.inspectOwnerRegistryRecord === "function" && typeof tcw.repairOwnerRegistryRecord === "function";
}

/** The repair's errors, and any throw around it, go to the session log. */
export function reportRegistryRepairError(error: unknown): void {
  logSession("registry_repair", "error", error);
}

/**
 * Read the owner's record (nothing is signed or written). An SDK without the method, or a throw, answers "unavailable",
 * which shows nothing.
 */
export async function inspectRegistryRecord(tcw: RegistryRepairClient | null | undefined): Promise<OwnerRegistryRecordState> {
  if (!tcw || !registryRepairSupported(tcw)) return "unavailable";
  try {
    return await tcw.inspectOwnerRegistryRecord!();
  } catch (error) {
    reportRegistryRepairError(error);
    return "unavailable";
  }
}

/**
 * Ask the SDK to repair the record. Called as a method (the SDK reads `this`), with no arguments on a session whose wallet
 * signs; on a restored session the owner's OpenKey signs it (ownerSignedRecord.ts). Not tied to the finish-setup kill
 * switch: the repair writes the full record, which is what the switch waits for. An owner who closes the approval answers
 * "declined"; any other refusal or throw is logged and answers "unavailable".
 */
export async function repairRegistryRecord(tcw: RegistryRepairClient, connect?: StepUpConnect): Promise<RegistryRepairResult> {
  if (!registryRepairSupported(tcw)) return "unavailable";
  try {
    const { outcome, declined } = await watchOwnerDecline(() => withOwnerRecordSignature(
      tcw, "repair", (options) => (options ? tcw.repairOwnerRegistryRecord!(options) : tcw.repairOwnerRegistryRecord!()), connect));
    return outcome === "unavailable" && declined ? "declined" : outcome;
  } catch (error) {
    reportRegistryRepairError(error);
    return isOwnerDecline(error) ? "declined" : "unavailable";
  }
}
