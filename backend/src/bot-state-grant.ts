// Schema and verifier for signed per-bot sovereign state UCAN grants.
// Strictly scoped to `xyz.tinycloud.tinychat/threads/bots/state/v1/<botId>/` (`tinycloud.kv/get`, `tinycloud.kv/put`),
// silently attenuated from the owner's existing `threads/` permission and completely disjoint from `threads/bots/v1/`.

import { verifySiweSession, type SessionRenewal } from "@tinyboilerplate/server";
import { makePkhSpaceId, verifyDidKeyEd25519Signature } from "@tinycloud/sdk-core";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { sameTinyCloudNode } from "@tinyboilerplate/core";
import { botStatePrefixFor } from "@tinyboilerplate/core/tcap";
import { historyBotId } from "./bot-history.js";
import { sessionAuthorityEnd } from "./bot-history-key.js";

/** Longest lifetime accepted for a bot-state KV grant: 90 days, still bounded by session authority end. */
export const BOT_STATE_GRANT_MAX_MS = 90 * 86_400_000;

export interface StateGrant {
  cid: string;
  authorization: string;
  ownerAddress: string;
  chainId: number;
  spaceId: string;
  backendDid: string;
  expiresAt: Date;
  resources: [{ service: "kv"; space: string; path: string; actions: string[] }];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Validates and projects an owner-signed EdDSA UCAN grant for one bot's sovereign state directory:
 * - exactly one resource: `<applicationsSpace>/kv/xyz.tinycloud.tinychat/threads/bots/state/v1/<botId>/`
 * - exactly two actions: `tinycloud.kv/get` and `tinycloud.kv/put` (no `del`, no `list`, no broader prefix)
 * - EdDSA signature over JWT header.payload verified against `payload.iss` did:key
 * - SIWE session (plus optional renewal bearer) verified for `address` on chainId 1
 */
export async function projectBotStateGrant(
  node: TinyCloudNode,
  host: string,
  address: string,
  envelope: { serialized: string; siwe: string; signature: string },
  botKey?: string,
  renewal?: SessionRenewal,
): Promise<StateGrant> {
  const fail = (): never => {
    throw new Error("state_grant_rejected");
  };
  // Validate address and botKey before reading anything from the untrusted envelope.
  let botId: string;
  try {
    botId = historyBotId(address, botKey);
  } catch {
    return fail();
  }
  const path = botStatePrefixFor(botId);

  let bundle: unknown;
  try {
    bundle = JSON.parse(envelope.serialized);
  } catch {
    return fail();
  }
  if (
    !isObject(bundle)
    || typeof bundle.host !== "string"
    || !sameTinyCloudNode(bundle.host, host)
    || !isObject(bundle.delegationHeader)
    || typeof bundle.delegationHeader.Authorization !== "string"
  ) {
    return fail();
  }

  const authorization = bundle.delegationHeader.Authorization;
  const parts = authorization.replace(/^Bearer /i, "").split(".");
  if (parts.length !== 3 || node.computeDelegationCid(authorization) !== bundle.cid) return fail();

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  } catch {
    return fail();
  }
  if (
    !isObject(header)
    || !isObject(payload)
    || header.alg !== "EdDSA"
    || typeof payload.iss !== "string"
    || !payload.iss.startsWith("did:key:")
    || !verifyDidKeyEd25519Signature(
      payload.iss.split("#")[0]!,
      Buffer.from(`${parts[0]}.${parts[1]}`),
      Buffer.from(parts[2]!, "base64url"),
    )
  ) {
    return fail();
  }

  let session: Awaited<ReturnType<typeof verifySiweSession>>;
  try {
    session = await verifySiweSession(envelope.siwe, envelope.signature);
  } catch {
    return fail();
  }
  const expires = sessionAuthorityEnd(session, renewal);
  const now = Date.now();
  if (
    session.address.toLowerCase() !== address.toLowerCase()
    || session.chainId !== 1
    || !Number.isFinite(expires)
    || typeof payload.exp !== "number"
    || payload.exp * 1000 <= now + 60_000
    || payload.exp * 1000 > Math.min(expires, now + BOT_STATE_GRANT_MAX_MS + 300_000)
    || (payload.nbf !== undefined && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf * 1000 > now))
    || typeof payload.aud !== "string"
    || payload.aud.split("#")[0]?.toLowerCase() !== node.did.toLowerCase()
    || !Array.isArray(payload.prf)
    || payload.prf.length === 0
    || payload.prf.some((proof: unknown) => typeof proof !== "string" || !proof)
  ) {
    return fail();
  }

  const spaceId = makePkhSpaceId(session.address, 1, "applications");
  const uri = `${spaceId}/kv/${path}`;
  if (!isObject(payload.att) || Object.keys(payload.att).length !== 1 || !isObject(payload.att[uri])) {
    return fail();
  }
  const actions = ["tinycloud.kv/get", "tinycloud.kv/put"];
  const abilities = payload.att[uri];
  if (
    Object.keys(abilities).length !== 2
    || !actions.every(action => {
      const clauses = abilities[action];
      return Array.isArray(clauses) && (clauses.length === 0 || (clauses.length === 1 && isObject(clauses[0]) && Object.keys(clauses[0]).length === 0));
    })
  ) {
    return fail();
  }

  return {
    cid: bundle.cid as string,
    authorization,
    ownerAddress: address.toLowerCase(),
    chainId: 1,
    spaceId,
    backendDid: node.did,
    expiresAt: new Date(payload.exp * 1000),
    resources: [{ service: "kv", space: spaceId, path, actions }],
  };
}
