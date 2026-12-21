// The names the app needs at start for rules and reasons (feedRules.ts): everything else about them loads on demand.
export const RULE_MESSAGE_TYPE = "feed.rule";
export const REASON_MESSAGE_TYPE = "feed.reason";
/** The private payload of an answer the owner's rule gave (ruleEnforcer.ts). An owner's own tap never carries it. */
export const RULE_ANSWER_TYPE = "feed.rule-answer";
/** /chat/feed?rules=<rule id> opens the Rules list (the revoke link on every use of a rule). */
export const RULES_LINK_PARAM = "rules";
