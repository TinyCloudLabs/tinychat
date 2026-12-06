// The SIWE nonce is single-use and lives five minutes. The SDK builds the SIWE with it before OpenKey signs, then
// finishes the session (node host, account setup) after, which can run past the nonce's life. When the signature is in
// and the final session is still not done as the nonce nears its end, the signed bytes are verified once and the bearer
// is kept here, in memory only, for this sign-in attempt. A sign-in that finishes sooner verifies exactly as before.

/** The nonce is five minutes old at the backend; verify with time to spare. */
export const EARLY_VERIFY_AFTER_MS = 3.5 * 60_000;

type Verified = { token: string; expiresIn: number };
type Signed = { address: string; message: string; signature: string };
type SignInClient = { authorizeTinyCloud(request: never, options?: never): Promise<unknown> };

export interface EarlyVerifyServices {
  verify(message: string, signature: string): Promise<Verified>;
  now?: () => number;
  /** Runs `run` after `ms`; returns the function that cancels it. */
  schedule?: (run: () => void, ms: number) => () => void;
}

export interface EarlyVerify {
  /** The client the SDK signs through, reporting each signed result to this attempt. Nothing else changes. */
  observe<C extends SignInClient>(client: C): C;
  /** The bearer for the session the SDK finally signed: the early one if it covers exactly these bytes, else a normal verify. */
  settle(session: { address: string; siwe: string; signature: string }, verifyNow: () => Promise<Verified>): Promise<Verified>;
  /** Cancel, error or sign-out: nothing staged survives. */
  dispose(): void;
}

function signedResult(result: unknown): Signed | undefined {
  const { address, signedMessage, signature } = (result ?? {}) as Record<string, unknown>;
  return typeof address === "string" && typeof signedMessage === "string" && typeof signature === "string"
    ? { address, message: signedMessage, signature }
    : undefined;
}

function sameSigned(a: Signed, b: Signed): boolean {
  return a.address.toLowerCase() === b.address.toLowerCase() && a.message === b.message && a.signature === b.signature;
}

/** `nonceIssuedAt` is when the backend issued the nonce the SDK was given (the clock of `services.now`). */
export function createEarlyVerify(services: EarlyVerifyServices, nonceIssuedAt: number): EarlyVerify {
  const now = services.now ?? Date.now;
  const schedule = services.schedule ?? ((run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  });
  let latest: Signed | undefined;
  // Held only here: never written to storage, never logged. `result` is the one verify this attempt may send.
  let early: { signed: Signed; result: Promise<{ verified: Verified } | { failed: true }> } | undefined;
  let stale = false;
  let cancelTimer: (() => void) | undefined;
  let done = false;

  function startEarlyVerify() {
    cancelTimer = undefined;
    if (done || !latest || early) return;
    const signed = latest;
    // Caught here so a failed early verify never surfaces unhandled; settle falls back to a normal verify.
    early = {
      signed,
      result: services.verify(signed.message, signed.signature).then(
        (verified) => ({ verified }),
        () => ({ failed: true as const }),
      ),
    };
  }

  function onSigned(signed: Signed) {
    if (done) return;
    latest = signed;
    // A different message after the nonce was spent cannot reuse that bearer.
    if (early && !sameSigned(early.signed, signed)) stale = true;
    if (!early && !cancelTimer) cancelTimer = schedule(startEarlyVerify, Math.max(0, nonceIssuedAt + EARLY_VERIFY_AFTER_MS - now()));
  }

  function dispose() {
    done = true;
    cancelTimer?.();
    cancelTimer = undefined;
    latest = undefined;
    early = undefined;
  }

  return {
    observe<C extends SignInClient>(client: C): C {
      return new Proxy(client, {
        get(target, prop) {
          if (prop === "authorizeTinyCloud") {
            return async (request: never, options?: never) => {
              const result = await target.authorizeTinyCloud(request, options);
              const signed = signedResult(result);
              if (signed) onSigned(signed);
              return result;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    async settle(session, verifyNow) {
      const final: Signed = { address: session.address, message: session.siwe, signature: session.signature };
      const staged = early;
      const usable = staged !== undefined && !stale && sameSigned(staged.signed, final);
      dispose();
      if (usable) {
        const outcome = await staged.result;
        if ("verified" in outcome) return outcome.verified;
      }
      return verifyNow();
    },
    dispose,
  };
}
