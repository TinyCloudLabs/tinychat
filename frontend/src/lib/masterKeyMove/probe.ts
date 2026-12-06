// TC-4549: does this account still hold connector keys sealed to its whole encryption network? Reads only what the
// sign-in already carries (the stored header of each connector key): no approval, no OpenKey, no decrypt.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { probeConnectorKeys } from "../connectors/legacyKeyReseal";

/** "legacy": at least one key is on the whole network. "clean": none is. "unknown": could not tell, and none was seen to be legacy. */
export type MasterKeyVerdict = "legacy" | "clean" | "unknown";

/** Only "legacy" shows the card; "clean" and "unknown" show nothing and never prompt, and "unknown" is never read as "clean". */
export async function probeMasterKeyData(tcw: Pick<TinyCloudWeb, "secrets">): Promise<MasterKeyVerdict> {
  const states = Object.values(await probeConnectorKeys(tcw));
  if (states.includes("legacy")) return "legacy";
  return states.includes("unknown") ? "unknown" : "clean";
}
