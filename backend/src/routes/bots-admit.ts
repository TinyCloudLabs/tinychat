// TC-3325: may one bot message another? Asked by a bots service during a turn, never by a browser.
//
// The call is authenticated by its signature alone (bots-signed-call.ts), made with a secret of its own. The owner
// and the bot that wants to send are the ones that were signed; the body may only repeat them.
import express, { Router } from "express";
import { NonceGuard, SIGNED_SCHEME, verifyCall } from "../bots-signed-call.js";
import { addressFromOwnerDid, type BotsRegistry } from "../bots-registry.js";

export const BOTS_ADMIT_PATH = "/api/internal/bots/admit";
/** The body is three short fields. Anything longer is not a call this route answers. */
export const BOTS_ADMIT_MAX_BYTES = 512;
/** The shortest value the bots service itself accepts for this secret (bots/src/config.ts). */
const MIN_CALL_SECRET_CHARS = 43;

/**
 * The secret these calls are signed with, exactly as the bots service reads it. Not set, or shorter than the bots
 * service would accept: there is none, and the route answers nothing.
 */
export function admitSecretFromEnv(env: Record<string, string | undefined>): string | undefined {
  const secret = env.BOTS_BACKEND_CALL_SECRET;
  return secret && secret.length >= MIN_CALL_SECRET_CHARS ? secret : undefined;
}

/**
 * Mount it before the global body parser and before the CSRF check: the signature is over the exact bytes sent, and
 * the caller is a service, which sends no browser header.
 *
 * Without `secret` (BOTS_BACKEND_CALL_SECRET) or without the record of bots, nothing is answered: every call is 401.
 */
export function createBotsAdmitRouter(opts: { secret: string | undefined; registry: Pick<BotsRegistry, "admit"> | undefined }): Router {
  const { secret, registry } = opts;
  const nonces = new NonceGuard();
  const router = Router();
  router.post(BOTS_ADMIT_PATH, express.raw({ type: () => true, limit: BOTS_ADMIT_MAX_BYTES }), async (req, res) => {
    const authorization = req.headers.authorization;
    if (!secret || !registry || !authorization?.startsWith(SIGNED_SCHEME)) { res.status(401).end(); return; }
    const bytes: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // What was signed includes the path and query exactly as requested, and the environment of the service that asks.
    // Which environment is not known before the call verifies; a call refused for its environment keeps its nonce.
    const request = { method: req.method, path: req.originalUrl, body: bytes };
    const claims = verifyCall(authorization, request, { secret, direction: "to-backend", environment: "private", nonces })
      ?? verifyCall(authorization, request, { secret, direction: "to-backend", environment: "regular", nonces });
    if (!claims) { res.status(401).end(); return; }

    const invalid = () => { res.status(400).json({ error: "invalid" }); };
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      invalid();
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 3) { invalid(); return; }
    const owner: unknown = Reflect.get(value, "owner");
    const sourceKey: unknown = Reflect.get(value, "sourceKey");
    const targetKey: unknown = Reflect.get(value, "targetKey");
    // The body may only repeat the owner and the sender that were signed.
    if (owner !== claims.owner || sourceKey !== claims.bot || typeof targetKey !== "string") { invalid(); return; }

    const address = addressFromOwnerDid(claims.owner);
    if (!address) { res.json({ admitted: false, reason: "unknown_source" }); return; }
    // The record decides, and fails closed: any error there is a refusal, never a yes.
    res.json(await registry.admit(address, claims.bot, targetKey, claims.env));
  });
  return router;
}
