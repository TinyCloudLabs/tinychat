// Build-time opt-in for the owner approving a Feed rule (the suggested rule and its Review rule / Approve rule steps).
// OFF by default: nothing in the app applies an approved rule or enforces its safety floor yet, so no rule can be approved.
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
