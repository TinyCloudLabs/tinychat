import type { startTrustBotReads } from "../trustbot-reads/setup.js";
import type { TrustbotGrantRecords } from "./erase-steps.js";

type StartOptions = Parameters<typeof startTrustBotReads>[0];

/**
 * TC-4416: starts TrustBot's grant stores for the account erase when TrustBot reads are off for serving. The start gets the same
 * identity and delegate list as TrustBot's own start in `index.ts`, so the reader cannot collide with a grant this backend issues.
 * `undefined` when the enclave identity is unavailable: the erase then fails the step and retries.
 */
export async function startEraseTrustbotStores(
  start: typeof startTrustBotReads,
  options: Pick<StartOptions, "backendNode" | "backendDid" | "host">,
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly TrustbotGrantRecords[] | undefined> {
  const reads = await start({ ...options, otherDelegateDids: [env.MCP_CHAT_SERVICE_DID] });
  return reads ? [reads, reads.telegram] : undefined;
}
