// The names the app needs at start for rules and reasons (feedRules.ts): everything else about them loads on demand.
export const RULE_MESSAGE_TYPE = "feed.rule";
export const REASON_MESSAGE_TYPE = "feed.reason";
/** The private payload of an answer the owner's rule gave (ruleEnforcer.ts). An owner's own tap never carries it. */
export const RULE_ANSWER_TYPE = "feed.rule-answer";
/** Any payload type of a rule's, known or not, in any letter case (as SQL `LIKE 'feed.rule%'` reads it). */
export const isRuleType = (type: unknown) => typeof type === "string" && type.toLowerCase().startsWith(RULE_MESSAGE_TYPE);
/** An answer a rule gave that the owner has not looked at since. */
export const isUnseenRuleAnswer = (response: { payloadType?: string; createdAt: string }, seenAt: string | undefined) =>
  response.payloadType === RULE_ANSWER_TYPE && !(Date.parse(seenAt ?? "") >= Date.parse(response.createdAt));
/** /chat/feed?rules=<rule id> opens the Rules list (the revoke link on every use of a rule). */
export const RULES_LINK_PARAM = "rules";
