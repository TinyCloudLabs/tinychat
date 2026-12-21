// Build-time switch for Feed rules: approving one (the suggested rule and its Review rule / Approve rule steps) and
// answering cards with the approved ones (ruleEnforcer.ts), always together. OFF unless the build turns it on.
// Rules already saved stay listed and revocable either way.

/** Exact-match "true", the same contract the other frontend feature flags use. */
export function feedRuleApprovalEnabled(
  env: Record<string, unknown> = readViteEnv(),
): boolean {
  return env.VITE_FEED_RULE_APPROVAL_ENABLED === "true";
}

function readViteEnv(): Record<string, unknown> {
  try {
    return (import.meta.env ?? {}) as Record<string, unknown>;
  } catch {
    // No Vite env injection in this runtime (bun unit tests) — flag is off.
    return {};
  }
}
