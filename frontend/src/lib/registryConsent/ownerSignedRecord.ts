// Repairs or empties the owner's registry record with the owner's own signature on a session whose wallet cannot sign.
//
// A page reload restores the session with readOnlyAccountProvider, and the SDK asks the connected wallet for the owner's
// signature of the new record. `withOwnerRecordSignature` lets the owner's OpenKey approval answer that one request, through
// `withOwnerSignature`, for that one kind of record. The revoke does the same for its message (ownerSignedRevoke.ts).
import { canonicalLocationPayloadV2, validateLocationRecordV2Payload, type LocationRecordV2Payload } from "@tinycloud/sdk-core";
import { connectWallet } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { openKeyOwnerSigner, type StepUpConnect } from "../../apps/stepUp";
import { isReadOnlySession, withOwnerSignature } from "../replication/readOnlyAccountProvider";
import type { OwnerMessageSigner } from "./adapter";

/** `repair` signs a record that places the owner's spaces; `clear` signs an empty one. */
export type OwnerRecordKind = "repair" | "clear";

function isRecordOfKind(record: LocationRecordV2Payload, kind: OwnerRecordKind): boolean {
  return kind === "repair"
    ? record.nodes.length > 0 && record.spaces.length > 0 && record.encryptionNode !== null
    : record.nodes.length === 0 && record.spaces.length === 0 && record.encryptionNode === null;
}

/** Whether `message` is exactly the canonical v2 location record of `ownerDid`, of this kind. Anything else is refused. */
export function acceptsOwnerRecord(message: string, ownerDid: string | undefined, kind: OwnerRecordKind): boolean {
  if (!ownerDid) return false;
  let record: LocationRecordV2Payload;
  try { record = validateLocationRecordV2Payload(JSON.parse(message)); } catch { return false; }
  return canonicalLocationPayloadV2(record) === message
    && record.subject.toLowerCase() === ownerDid.toLowerCase()
    && isRecordOfKind(record, kind);
}

/**
 * Runs `work` (one SDK call that writes the owner's record). A session whose wallet signs runs it as it is, with no options.
 * On a restored session OpenKey connects for the session's owner and shows its approval screen for the one record of this
 * `kind`, and nothing else is signed. The signer is also handed to `work`, for an SDK whose call takes one; whichever of the
 * two the SDK asks, the same check runs and the owner is asked once.
 */
export async function withOwnerRecordSignature<T>(
  client: { readonly did?: string },
  kind: OwnerRecordKind,
  work: (options?: { signer: OwnerMessageSigner }) => Promise<T>,
  connect: StepUpConnect = connectWallet,
): Promise<T> {
  if (!isReadOnlySession(client)) return work();
  // Only a restored client is marked, so it is the whole client here.
  const restored = client as unknown as TinyCloudWeb;
  const ownerDid = client.did;
  const ownerSign = openKeyOwnerSigner(restored, connect);
  const accepts = (message: string) => acceptsOwnerRecord(message, ownerDid, kind);
  const signer: OwnerMessageSigner = async (message) => {
    if (!accepts(message)) throw new Error("registry_record_message_refused");
    return ownerSign(message);
  };
  return withOwnerSignature(restored as { provider?: unknown }, { accepts, sign: ownerSign }, () => work({ signer }));
}
