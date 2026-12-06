// The signer the finish-setup publish brings on a restored session (web-sdk 3.20.0 `ensureOwnerRegistryRecord({ signer })`).
// A restore's wallet cannot sign (readOnlyAccountProvider.ts), so the owner's OpenKey signs the record's one message,
// through the same step-up connection the grants use (apps/stepUp.ts). A session from a sign-in has a wallet that signs
// and gets no signer, so its publish is the SDK's own, as always.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { openKeyOwnerSigner } from "../../apps/stepUp";
import { isReadOnlySession } from "../replication/readOnlyAccountProvider";
import type { OwnerMessageSigner, RegistryPublishClient } from "./adapter";

/**
 * The owner signer for `client`, or undefined when its own wallet signs. Creating it asks for nothing: OpenKey connects
 * and prompts only when the SDK asks for the signature, which happens inside the owner's tap on "finish setup" (or on
 * Publish in the notice), never on load or restore.
 */
export function ownerSignerFor(client: RegistryPublishClient): OwnerMessageSigner | undefined {
  return isReadOnlySession(client) ? openKeyOwnerSigner(client as unknown as TinyCloudWeb) : undefined;
}
