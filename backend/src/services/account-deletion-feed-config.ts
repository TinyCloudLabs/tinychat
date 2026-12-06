/**
 * TC-4416: the account-deletion feed reader's settings, all from the environment. The reader is built only when
 * `ACCOUNT_DELETION_FEED_ENABLED` is `true`; anything else is one "disabled" line and no timer and no request.
 *
 * The feed is read from one pinned origin: https, no credentials, no path, no query, no fragment. The value must already be
 * the exact origin (no trailing slash), so what is configured is what is called. The token only ever lives in the returned
 * config; a problem names the variable and a reason code, never a value.
 */
export const FEED_ENV = {
  enabled: "ACCOUNT_DELETION_FEED_ENABLED",
  execute: "ACCOUNT_DELETION_FEED_EXECUTE",
  origin: "ACCOUNT_DELETION_FEED_ORIGIN",
  token: "ACCOUNT_DELETION_FEED_READ_TOKEN",
  environment: "ACCOUNT_DELETION_FEED_ENVIRONMENT",
  pollIntervalMs: "ACCOUNT_DELETION_FEED_POLL_INTERVAL_MS",
  maxEvents: "ACCOUNT_DELETION_FEED_MAX_EVENTS",
} as const;

export const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
export const MIN_POLL_INTERVAL_MS = 60_000;
export const MAX_POLL_INTERVAL_MS = 60 * 60_000;
export const DEFAULT_MAX_EVENTS = 50;
export const MAX_MAX_EVENTS = 1000;
/** The feed refuses a token shorter than this, so a shorter one can never work. */
export const MIN_TOKEN_LENGTH = 32;

export interface FeedConfigReady {
  state: "ready";
  /** `https://host[:port]`, exactly. */
  origin: string;
  token: string;
  /** The `environment` the feed must answer with. */
  environment: string;
  pollIntervalMs: number;
  /** False (the default): record what would be erased and call nothing. */
  execute: boolean;
  /** The circuit breaker: more events than this in one poll, or due in one hour, latches it. */
  maxEvents: number;
}

export type FeedConfig =
  | { state: "disabled" }
  /** Enabled but unusable: the reader is not built. Each problem is `<VARIABLE>:<reason>`, never a value. */
  | { state: "invalid"; problems: string[] }
  | FeedConfigReady;

/** The exact `https://host[:port]` origin, or null. A path, query, fragment, credentials or trailing slash all refuse. */
export function exactHttpsOrigin(raw: string | undefined): string | null {
  if (raw === undefined || raw !== raw.trim() || raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  return url.origin === raw ? raw : null;
}

function integerInRange(raw: string | undefined, fallback: number, min: number, max: number): number | null {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]{1,9}$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return value >= min && value <= max ? value : null;
}

export function feedConfigFromEnv(env: Record<string, string | undefined>): FeedConfig {
  if (env[FEED_ENV.enabled]?.trim() !== "true") return { state: "disabled" };
  const problems: string[] = [];

  const origin = exactHttpsOrigin(env[FEED_ENV.origin]);
  if (origin === null) problems.push(`${FEED_ENV.origin}:${env[FEED_ENV.origin] ? "invalid" : "missing"}`);

  const environment = exactHttpsOrigin(env[FEED_ENV.environment]);
  if (environment === null) problems.push(`${FEED_ENV.environment}:${env[FEED_ENV.environment] ? "invalid" : "missing"}`);

  const token = env[FEED_ENV.token];
  // Printable ASCII only: the value goes into a header.
  if (token === undefined || token === "") problems.push(`${FEED_ENV.token}:missing`);
  else if (token.length < MIN_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token)) problems.push(`${FEED_ENV.token}:invalid`);

  const pollIntervalMs = integerInRange(env[FEED_ENV.pollIntervalMs], DEFAULT_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS);
  if (pollIntervalMs === null) problems.push(`${FEED_ENV.pollIntervalMs}:invalid`);

  const maxEvents = integerInRange(env[FEED_ENV.maxEvents], DEFAULT_MAX_EVENTS, 1, MAX_MAX_EVENTS);
  if (maxEvents === null) problems.push(`${FEED_ENV.maxEvents}:invalid`);

  const execute = env[FEED_ENV.execute]?.trim();
  if (execute !== undefined && execute !== "" && execute !== "true" && execute !== "false") problems.push(`${FEED_ENV.execute}:invalid`);

  if (problems.length > 0 || origin === null || environment === null || token === undefined || pollIntervalMs === null || maxEvents === null) {
    return { state: "invalid", problems };
  }
  return { state: "ready", origin, token, environment, pollIntervalMs, execute: execute === "true", maxEvents };
}
