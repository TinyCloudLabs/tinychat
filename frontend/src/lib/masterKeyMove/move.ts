// TC-4549: the Home card's move. It is the Connectors page's own move (lib/connectors/legacyKeyReseal.ts) with the same
// one approval: one whole-network decrypt entry, described by LEGACY_KEYS_APPROVAL_DESCRIPTION, lasting at most an
// hour and never renewed. Then each older key is resealed to its own key, and the stored headers are probed again:
// they, not the report, decide whether anything is left.
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { stepUpForApp, type StepUpConnect } from "../../apps/stepUp";
import { LEGACY_NETWORK_APPROVAL_MAX_MS, legacyNetworkDecryptRequest } from "../connectors/encryptionGrant";
import { moveLegacyConnectorKeys } from "../connectors/legacyKeyReseal";
import { probeMasterKeyData } from "./probe";

/**
 * "nothing": no key was on the whole network. "declined": the approval was not given and nothing was touched.
 * "moved": no key is left there and none failed. "partial": some moved, some did not. "failed": none moved.
 * "wrong-account": OpenKey answered for a different account than the one signed in; nothing was touched.
 */
export type MasterKeyMoveOutcome = "nothing" | "declined" | "moved" | "partial" | "failed" | "wrong-account";

export type MasterKeyMoveTcw = Pick<TinyCloudWeb, "secrets" | "kv" | "session" | "setRuntimePermissionSigner" | "requestPermissions" | "hasPermissions">;

export async function moveMasterKeyData(tcw: MasterKeyMoveTcw, address: string, connect?: StepUpConnect): Promise<MasterKeyMoveOutcome> {
  const verdict = await probeMasterKeyData(tcw);
  if (verdict === "unknown") return "failed";
  if (verdict === "clean") return "nothing";
  const request = legacyNetworkDecryptRequest(address) as PermissionEntry[];
  // A session that already holds the grant is not asked again: stepUpForApp does not check.
  if (!tcw.hasPermissions(request)) {
    let approved: boolean;
    try {
      approved = await stepUpForApp(tcw as TinyCloudWeb, request, connect, { maxExpiryMs: LEGACY_NETWORK_APPROVAL_MAX_MS });
    } catch (error) {
      return error instanceof Error && error.message === "one_apps_owner_changed" ? "wrong-account" : "failed";
    }
    if (!approved) return "declined";
  }
  let report;
  try {
    report = await moveLegacyConnectorKeys(tcw);
  } catch {
    return "failed";
  }
  const left = await probeMasterKeyData(tcw).catch((): "unknown" => "unknown");
  if (left === "clean" && report.failed.length === 0) return "moved";
  return report.moved.length > 0 ? "partial" : "failed";
}
