// Switch for the Home card that asks an account holding older connector keys to move them onto their own keys (TC-4549).
//
// OFF by default and not set in frontend/.env.production or wrangler.toml: turning it on is the owner's decision.

/**
 * On only when VITE_MASTER_KEY_NUDGE is exactly "true". Off: the card renders nothing and nothing is probed. Read at
 * call time, so a test can set `import.meta.env` around the flow it checks.
 */
export function masterKeyNudgeEnabled(): boolean {
  return import.meta.env.VITE_MASTER_KEY_NUDGE === "true";
}
