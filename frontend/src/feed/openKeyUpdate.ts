import { findSecrets, THREAD_MESSAGE_MAX_LENGTH, type BoardRecord, type ThreadMessage } from "@tinyboilerplate/core/feed/sitrep";
import { isValidApprovalCode } from "./openKeyApprovalEmbed";

/**
 * What OpenKey reported for an approval, told to its agent the moment it happens. It travels as a comment on the card,
 * so the agent can go on at once while the card stays open until the owner presses OK. The card draws it in its own
 * section, read back from the comment's words: a reload and the owner's other devices show the same thing.
 */
export type OpenKeyResult = { outcome: "approved"; code?: string } | { outcome: "declined" };

const APPROVED = "Approved in OpenKey.";
const CODE = `${APPROVED} Approval code: `;
/** A code too long for a comment goes with the answer instead. */
const CODE_LATER = `${APPROVED} The approval code comes when I press OK.`;
const DECLINED = "Declined in OpenKey.";

export function openKeyUpdateText(result: OpenKeyResult): string {
  if (result.outcome === "declined") return DECLINED;
  if (!result.code) return APPROVED;
  const text = `${CODE}${result.code}`;
  return text.length <= THREAD_MESSAGE_MAX_LENGTH && !findSecrets(text).length ? text : CODE_LATER;
}

export function parseOpenKeyUpdate(text: string): OpenKeyResult | null {
  if (text === DECLINED) return { outcome: "declined" };
  if (text === APPROVED || text === CODE_LATER) return { outcome: "approved" };
  if (!text.startsWith(CODE)) return null;
  const code = text.slice(CODE.length);
  return isValidApprovalCode(code) ? { outcome: "approved", code } : null;
}

/** The latest result told to the agent for this issuance of an OpenKey approval. An earlier issuance's is a comment like any other. */
export function latestOpenKeyUpdate(record: BoardRecord, threads: readonly ThreadMessage[]): { message: ThreadMessage; result: OpenKeyResult } | undefined {
  if (record.kind !== "approval" || record.approvalType !== "openkey") return undefined;
  const issued = Date.parse(record.issuedAt);
  let latest: { message: ThreadMessage; result: OpenKeyResult } | undefined;
  for (const message of threads) {
    if (message.side !== "sam" || message.kind !== "approval" || message.id !== record.id || Date.parse(message.at) < issued) continue;
    if (latest && latest.message.at >= message.at) continue;
    const result = parseOpenKeyUpdate(message.text);
    if (result) latest = { message, result };
  }
  return latest;
}
