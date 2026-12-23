// An answer the owner's rule gave (ruleEnforcer.ts writes it): how the Feed tells it from the owner's own tap.
import type { FeedResponsePayload } from "@tinycloud/sdk-services/feed";
import { RULE_ANSWER_TYPE } from "./feedRuleNames";

/** Which rule gave this answer, from its private payload: undefined for an owner's own answer or a malformed payload. */
export function ruleAnswerOf(payload: FeedResponsePayload | undefined): { ruleId: string; choiceLabel: string } | undefined {
  if (payload?.type !== RULE_ANSWER_TYPE || payload.version !== 1) return undefined;
  const data = payload.data as Record<string, unknown> | null;
  return data && typeof data === "object" && typeof data.ruleId === "string" && typeof data.choiceLabel === "string"
    ? { ruleId: data.ruleId, choiceLabel: data.choiceLabel } : undefined;
}
