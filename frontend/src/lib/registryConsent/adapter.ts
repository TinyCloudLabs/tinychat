// TC-3547: the typed seam between TinyChat and the SDK's registry publish. The SDK's own signature prompt (wallet or
// OpenKey) is the owner's consent; this file only calls it and reads the verdict.
import type { RegistryPublishOutcome } from "@tinycloud/web-sdk";
import { DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL, lookupOwnerRegistryVerdict } from "@tinycloud/sdk-core";
import { logSession } from "../debugLog";
import { finishSetupRegistryPublishEnabled } from "./publishFlag";

export type { RegistryPublishOutcome };

/** The slice of the SDK client this adapter touches. */
export interface RegistryPublishClient {
  ensureOwnerRegistryRecord(): Promise<RegistryPublishOutcome>;
  /** The owner's did:pkh. */
  readonly did?: string;
}

/** The SDK's own error hook, and ours, go to the session log. The SDK never fails a sign-in on these. */
export function reportRegistryPublishError(error: unknown): void {
  logSession("registry_publish", "error", error);
}

/**
 * Ask the SDK to publish the record. Called as a method (the SDK reads `this`). Never throws: the SDK promises not to,
 * and a throw from anywhere else is logged and reported as "unavailable". With the kill switch off (publishFlag.ts) the
 * SDK is not asked and the answer is "unavailable", which writes nothing.
 */
export async function ensureRegistryRecord(
  tcw: RegistryPublishClient,
  enabled: () => boolean = finishSetupRegistryPublishEnabled,
): Promise<RegistryPublishOutcome> {
  if (!enabled()) return "unavailable";
  try {
    return await tcw.ensureOwnerRegistryRecord();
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
  lookup: VerdictLookup = lookupOwnerRegistryVerdict,
): Promise<boolean> {
  const subject = tcw?.did;
  if (!subject) return false;
  try {
    const verdict = await lookup(subject, { registryUrl: DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL });
    return verdict.status === "unregistered" && verdict.offline !== true;
  } catch {
    return false;
  }
}

// Repair of an incomplete record (incident 2026-11-30, publishFlag.ts): the old finish-setup publish wrote a record that
// lists only the `applications` space and no encryption node, so the account's other spaces cannot be reached. The SDK
// reads the record and, only when something is missing, asks the owner to sign the full one in OpenKey.
// TODO: import these two types from @tinycloud/web-sdk once a release ships `inspectOwnerRegistryRecord()` and
// `repairOwnerRegistryRecord()`, and drop the feature check in `registryRepairSupported`.

/** The owner's record: lists every space and the encryption node, misses some, is not there, or could not be read. */
export type OwnerRegistryRecordState = "complete" | "incomplete" | "absent" | "unavailable";
/** The repair's answer. "needs-one": this page cannot sign the record; the owner finishes on TinyCloud One. */
export type RegistryRepairOutcome = "repaired" | "already-complete" | "absent" | "needs-one" | "unavailable";

/** The slice of the SDK client the repair touches. Both methods are absent from an SDK that predates the repair. */
export interface RegistryRepairClient {
  inspectOwnerRegistryRecord?(): Promise<OwnerRegistryRecordState>;
  repairOwnerRegistryRecord?(): Promise<RegistryRepairOutcome>;
  /** The owner's did:pkh. */
  readonly did?: string;
}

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
 * Ask the SDK to repair the record. Called as a method (the SDK reads `this`). Not tied to the finish-setup kill switch:
 * the repair writes the full record, which is what the switch waits for. A refused signature or any other throw is logged
 * and answers "unavailable".
 */
export async function repairRegistryRecord(tcw: RegistryRepairClient): Promise<RegistryRepairOutcome> {
  if (!registryRepairSupported(tcw)) return "unavailable";
  try {
    return await tcw.repairOwnerRegistryRecord!();
  } catch (error) {
    reportRegistryRepairError(error);
    return "unavailable";
  }
}
