// The rule suggestions the owner said "Not now" to, on this device. Kept apart from ruleSuggest.ts so that sign-out can
// clear them without loading the rules code.

export const DISMISSED_RULES_KEY = "tinychat:feed-rule-dismissed:v1";

/** Sign-out: the key holds agent ids and project names and is not scoped to an account, so it goes device-wide. */
export function clearDismissedSuggestions(): void {
  try { window.localStorage.removeItem(DISMISSED_RULES_KEY); } catch { /* Nothing to clear. */ }
}
