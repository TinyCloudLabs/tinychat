import { randomBytes } from "crypto";
import { SiweMessage } from "siwe";
import { SignJWT, jwtVerify } from "jose";
import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";

// ── Types ────────────────────────────────────────────────────────────

export interface NonceEntry {
  nonce: string;
  address: string;
  createdAt: number;
}

export interface NonceStore {
  /** Omit `address` for an unbound nonce: the /verify call binds it to the recovered signer. */
  generate(address?: string): string;
  validate(address: string, nonce: string): boolean;
}

export interface SessionTokenPayload {
  address: string;
}

/**
 * A lease renewal `/api/auth/verify-renewal` verified: the session key `sessionDid` holds an owner grant whose
 * authority the node renewed until `end` (Unix seconds, never after the owner-signed lease).
 */
export interface SessionRenewal {
  sessionDid: string;
  end: number;
}

// ── Nonce Store ─────────────────────────────────────────────────────

const NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_PENDING_NONCES = 2048;

/**
 * Create an in-memory nonce store for SIWE authentication.
 *
 * Nonces are:
 * - Cryptographically random (32 bytes hex)
 * - Bound to a specific address, or unbound (native sign-in: the delegation's
 *   address isn't known until OpenKey signs; the nonce is bound at /verify)
 * - Single-use (deleted after validation)
 * - Short-lived (5 minute TTL)
 */
export function createNonceStore(): NonceStore {
  const store = new Map<string, NonceEntry>();

  // Periodic cleanup of expired nonces
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store) {
      if (now - entry.createdAt > NONCE_TTL_MS) {
        store.delete(key);
      }
    }
  }, 60_000);
  cleanupInterval.unref();

  const tryConsume = (key: string): boolean => {
    const entry = store.get(key);
    if (!entry) return false;
    // Delete immediately — single use
    store.delete(key);
    return Date.now() - entry.createdAt <= NONCE_TTL_MS;
  };

  return {
    generate(address?: string): string {
      if (store.size >= MAX_PENDING_NONCES) {
        const now = Date.now();
        for (const [key, entry] of store) {
          if (now - entry.createdAt > NONCE_TTL_MS) store.delete(key);
        }
        if (store.size >= MAX_PENDING_NONCES) {
          const oldest = store.keys().next().value;
          if (oldest !== undefined) store.delete(oldest);
        }
      }
      const normalizedAddress = address?.toLowerCase() ?? "";
      const nonce = randomBytes(32).toString("hex");
      const key = `${normalizedAddress}:${nonce}`;

      store.set(key, {
        nonce,
        address: normalizedAddress,
        createdAt: Date.now(),
      });

      return nonce;
    },

    validate(address: string, nonce: string): boolean {
      const normalizedAddress = address.toLowerCase();
      // An unbound nonce validates under the address the SIWE recovered; the
      // address embedded in the message is what the backend session binds to.
      return tryConsume(`${normalizedAddress}:${nonce}`) || tryConsume(`:${nonce}`);
    },
  };
}

// ── SIWE Verification ───────────────────────────────────────────────

export interface VerifiedSiweSession {
  address: string;
  chainId: number;
  uri: string;
  domain: string;
  expirationTime?: string;
  nonce: string;
  resources?: string[];
}

/**
 * Verify a SIWE signature locally, without consulting the login nonce store.
 * An expired signature is checked at its last valid instant so callers can
 * distinguish a valid expired session from a forged signature.
 */
export async function verifySiweSession(
  message: string,
  signature: string,
): Promise<VerifiedSiweSession> {
  const parsed = new SiweMessage(message);
  const expiry = Date.parse(parsed.expirationTime ?? "");
  const time = Number.isFinite(expiry) && expiry <= Date.now()
    ? new Date(expiry - 1).toISOString() : undefined;
  const result = await parsed.verify({ signature, ...(time ? { time } : {}) });
  if (!result.success) throw new Error("SIWE signature verification failed");
  return {
    address: result.data.address,
    chainId: result.data.chainId,
    domain: result.data.domain,
    uri: result.data.uri,
    expirationTime: result.data.expirationTime,
    resources: result.data.resources,
    nonce: result.data.nonce,
  };
}

/**
 * Verify a login SIWE. Returns the signed address, nonce and optional
 * expiration time.
 */
export async function verifySIWE(
  message: string,
  signature: string,
): Promise<{ address: string; nonce: string; domain: string; uri: string; chainId: number; resources?: string[]; expirationTime?: string }> {
  const { address, nonce, domain, uri, chainId, resources, expirationTime } = await verifySiweSession(message, signature);
  if (expirationTime && Date.parse(expirationTime) <= Date.now()) throw new Error("SIWE session expired");
  return { address, nonce, domain, uri, chainId, resources, expirationTime };
}

// ── Session Token ───────────────────────────────────────────────────

/**
 * Issue a session JWT signed with HS256. Subject is the wallet address.
 * A new token lasts at most SESSION_EXPIRATION_MS (90 days), and never beyond the signed SIWE expiry.
 * A bearer for a lease-renewed session also carries the `renewal` it was issued for.
 */
export async function issueSessionToken(
  address: string,
  privateKey: string,
  options?: { notAfter?: Date; renewal?: SessionRenewal },
): Promise<{ token: string; expiresIn: number }> {
  const now = Math.floor(Date.now() / 1000);
  let exp = now + SESSION_EXPIRATION_MS / 1000;
  if (options?.notAfter) {
    const notAfter = options.notAfter.getTime();
    if (!Number.isFinite(notAfter)) throw new Error("Invalid session expiration");
    exp = Math.min(exp, Math.floor(notAfter / 1000));
  }
  const expiresIn = exp - now;
  if (expiresIn <= 0) throw new Error("Session expiration must be in the future");

  const secret = new TextEncoder().encode(privateKey);
  const renewal = options?.renewal;
  const token = await new SignJWT({
    address: address.toLowerCase(),
    ...(renewal ? { renewal: { sessionDid: renewal.sessionDid, end: renewal.end } } : {}),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(address.toLowerCase())
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secret);

  return { token, expiresIn };
}

/**
 * Verify a session JWT issued by this backend.
 * Returns the wallet address from the token.
 */
export async function verifySessionToken(
  token: string,
  privateKey: string,
): Promise<{ address: string }> {
  const { address } = await verifySession(token, privateKey);
  return { address };
}

/**
 * Verify a session JWT issued by this backend. Returns the wallet address and, for a bearer issued to a lease-renewed
 * session, the renewal it was issued for. A malformed renewal claim is left out, so it renews nothing.
 */
export async function verifySession(
  token: string,
  privateKey: string,
): Promise<{ address: string; renewal?: SessionRenewal }> {
  const { issuedAt: _issuedAt, ...session } = await verifySessionClaims(token, privateKey);
  return session;
}

/**
 * `verifySession` plus `issuedAt`: the token's `iat` in Unix seconds, left out when the claim is missing or not a
 * number. A caller that refuses sessions issued before a moment (an erased address) reads it here.
 */
export async function verifySessionClaims(
  token: string,
  privateKey: string,
): Promise<{ address: string; renewal?: SessionRenewal; issuedAt?: number }> {
  const secret = new TextEncoder().encode(privateKey);

  const { payload } = await jwtVerify(token, secret, {
    algorithms: ["HS256"],
  });

  if (!payload.sub) {
    throw new Error("Session token missing 'sub' claim");
  }

  const issuedAt = typeof payload.iat === "number" && Number.isFinite(payload.iat) ? { issuedAt: payload.iat } : {};
  const claim = payload.renewal;
  if (
    typeof claim === "object" && claim !== null && "sessionDid" in claim && "end" in claim &&
    typeof claim.sessionDid === "string" && claim.sessionDid.startsWith("did:key:") && !claim.sessionDid.includes("#") &&
    typeof claim.end === "number" && Number.isSafeInteger(claim.end)
  ) {
    return { address: payload.sub, renewal: { sessionDid: claim.sessionDid, end: claim.end }, ...issuedAt };
  }
  return { address: payload.sub, ...issuedAt };
}
