// TC-4488: an erased account leaves no public registry record naming its node. The registry cannot delete a record, so the
// owner signs an empty one (no nodes, no spaces, no encryption node) at the next sequence. The SDK does the signing and the
// write (`clearOwnerRegistryRecord`); this file asks it, then reads the registry back itself and passes only an empty or
// absent v2 record with no v1 record beside it. It runs in the owner's own session ahead of OpenKey's deletion page: the key
// is destroyed there. The erase flow decides what a failure means (EraseAccountButton.tsx); every answer but `ok` is logged.
import { DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL, fetchLocationRecord, registryOwnerSubjectV1, type LocationRecordV2 } from "@tinycloud/sdk-core";
import { logSession } from "../debugLog";
import { isOwnerDecline } from "../openKeySigner";
import { readCurrentLocationRecord, type CurrentLocationRecordResult } from "../registryEditor/adapter";
import type { StepUpConnect } from "../../apps/stepUp";
import { watchOwnerDecline, type OwnerMessageSigner } from "./adapter";
import { withOwnerRecordSignature } from "./ownerSignedRecord";

/**
 * What the SDK answers. `cleared`: the empty record was signed and written. `already-empty`: the registry's record was
 * empty already. `absent`: the owner has no v2 record. `needs-one`: this origin may not sign for the owner. `unavailable`:
 * anything else, nothing is known to have been written.
 */
export type RegistryClearOutcome = "cleared" | "already-empty" | "absent" | "needs-one" | "unavailable";

/** The slice of the SDK client the clear touches. The method is absent from an SDK that predates it. */
export interface RegistryClearClient {
  /** `signer`, when given, signs the empty record for this one call: a restored wallet cannot. */
  clearOwnerRegistryRecord?(options?: { signer?: OwnerMessageSigner }): Promise<RegistryClearOutcome>;
  /** The owner's did:pkh. */
  readonly did?: string;
}

export type RegistryClearFailure =
  /** This origin may not sign for the owner (the phone app, a preview build). A retry cannot help. */
  | "needs-one"
  /** The owner closed or cancelled OpenKey's approval: nothing was written. */
  | "declined"
  /** The SDK could not clear it. */
  | "unavailable"
  /** The v2 record still lists a node, a space or an encryption node. */
  | "not-empty"
  /** The registry could not be read back, or its answer did not verify. */
  | "unreadable"
  /** The legacy v1 record is there. The SDK does not touch it, so it keeps naming the node. A retry cannot help. */
  | "v1-record";

/** The step's verdict for the erase flow. Only `ok` means no public record names the account's node. */
export type RegistryClearResult =
  | { status: "ok" }
  /** The SDK has no clear operation: nothing is asked, nothing is read. */
  | { status: "unsupported" }
  | { status: "failed"; reason: RegistryClearFailure };

/** Whether this SDK client can clear the record. */
export function registryClearSupported(client: RegistryClearClient | null | undefined): boolean {
  return typeof client?.clearOwnerRegistryRecord === "function";
}

/** A failure another try can fix. `needs-one` and a v1 record stay as they are however often it runs. */
export function registryClearRetryable(result: RegistryClearResult): boolean {
  return result.status === "failed" && result.reason !== "needs-one" && result.reason !== "v1-record";
}

/** A record that names no node and no space: what the clear leaves. */
export function isEmptyRegistryRecord(record: Pick<LocationRecordV2, "nodes" | "spaces" | "encryptionNode">): boolean {
  return record.nodes.length === 0 && record.spaces.length === 0 && record.encryptionNode === null;
}

/** What the legacy v1 table holds for the owner. A record with no address in it names nothing. */
export type LegacyRecordState = "absent" | "listed" | "unreadable";

type ReadRecord = (did: string) => Promise<CurrentLocationRecordResult>;
type ReadLegacy = (did: string) => Promise<LegacyRecordState>;

const readFromRegistry: ReadRecord = (did) => readCurrentLocationRecord(did, { registryUrl: DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL });

/** `GET /v1/locations/<subject>`: the subject is the owner's did:pkh on the registry's default chain, as the SDK reads it. */
const readLegacyFromRegistry: ReadLegacy = async (did) => {
  const subject = did.startsWith("did:key:") ? did : registryOwnerSubjectV1(did.slice(did.lastIndexOf(":") + 1));
  try {
    const record = await fetchLocationRecord(DEFAULT_TINYCLOUD_LOCATION_REGISTRY_URL, subject);
    return record === null || record.multiaddrs.length === 0 ? "absent" : "listed";
  } catch {
    return "unreadable";
  }
};

/**
 * Empty the owner's public record, then read the registry back. Called as a method (the SDK reads `this`); on a restored
 * session, whose wallet cannot sign, the owner's OpenKey signs the empty record (ownerSignedRecord.ts). Never throws: a
 * throw from the SDK is logged and reads as `unavailable`. With no v2 record to replace nothing is written. A second call
 * finds the empty record and answers `ok` again. The read-back is the check that counts, whatever the SDK said: the v2
 * record must be empty or absent, and the v1 table, which the SDK does not touch, must hold nothing for the owner. A
 * record that is listed, or one that cannot be read or verified, is a failure. Anything but `ok` goes to the session log.
 */
export async function clearOwnerRegistryRecord(
  client: RegistryClearClient,
  readRecord: ReadRecord = readFromRegistry,
  readLegacy: ReadLegacy = readLegacyFromRegistry,
  connect?: StepUpConnect,
): Promise<RegistryClearResult> {
  const result = await clearAndReadBack(client, readRecord, readLegacy, connect);
  if (result.status !== "ok") logSession("registry_clear", result.status === "failed" ? `not_emptied_${result.reason}` : "not_emptied_unsupported");
  return result;
}

async function clearAndReadBack(client: RegistryClearClient, readRecord: ReadRecord, readLegacy: ReadLegacy, connect?: StepUpConnect): Promise<RegistryClearResult> {
  if (!registryClearSupported(client)) return { status: "unsupported" };
  let outcome: RegistryClearOutcome;
  try {
    const asked = await watchOwnerDecline(() => withOwnerRecordSignature(
      client, "clear", (options) => (options ? client.clearOwnerRegistryRecord!(options) : client.clearOwnerRegistryRecord!()), connect));
    if (asked.outcome === "unavailable" && asked.declined) return { status: "failed", reason: "declined" };
    outcome = asked.outcome;
  } catch (error) {
    logSession("registry_clear", "error", error);
    return { status: "failed", reason: isOwnerDecline(error) ? "declined" : "unavailable" };
  }
  if (outcome === "needs-one") return { status: "failed", reason: "needs-one" };
  if (outcome !== "cleared" && outcome !== "already-empty" && outcome !== "absent") return { status: "failed", reason: "unavailable" };
  const did = client.did;
  if (!did) return { status: "failed", reason: "unreadable" };
  let read: CurrentLocationRecordResult;
  let legacy: LegacyRecordState;
  try {
    read = await readRecord(did);
    legacy = await readLegacy(did);
  } catch (error) {
    logSession("registry_clear", "error", error);
    return { status: "failed", reason: "unreadable" };
  }
  if (read.status === "error") return { status: "failed", reason: "unreadable" };
  if (read.status === "found" && !isEmptyRegistryRecord(read.record)) return { status: "failed", reason: "not-empty" };
  if (legacy === "unreadable") return { status: "failed", reason: "unreadable" };
  return legacy === "listed" ? { status: "failed", reason: "v1-record" } : { status: "ok" };
}
