// A session restored through its renewal lease runs past its SIWE's signed end. The transcript-writer grant is accepted up to
// the renewed end only when the verify-renewal bearer carries it for the same session key (never from the request body), the
// renewal is stored beside the grant, and every later check of the stored grant uses it. When the renewal ends the grant does.
import { afterEach, describe, expect, it } from "bun:test";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import type { StoredDelegation } from "@tinyboilerplate/core";
import type { DelegationMetadata, SessionRenewal } from "@tinyboilerplate/server";
import { parseStoredGrant, verifyTranscriptWriterGrant } from "../delegation-verify.js";
import { createDelegationRouter } from "../routes/delegations.js";
import { makeSignedTranscriptGrant, type SignedTranscriptGrant } from "./helpers/transcript-grant.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const seconds = (ms: number) => Math.floor(ms / 1000);
const renewalFor = (sessionDid: string, end: number): SessionRenewal => ({ sessionDid, end: seconds(end) });
const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

/** A session whose SIWE ended an hour ago, and its grant to the backend, which ends in two days. */
async function lapsedGrant(now: number, grantEnd = now + 2 * DAY): Promise<SignedTranscriptGrant> {
  return makeSignedTranscriptGrant({ now, expirationTime: new Date(now - HOUR).toISOString(), expiresAt: seconds(grantEnd) });
}
const inputOf = (grant: SignedTranscriptGrant, renewal?: SessionRenewal) => ({
  serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature, address: grant.address,
  backendDid: grant.backendDid, configuredHost: grant.configuredHost, ...(renewal ? { renewal } : {}),
});

describe("transcript-writer grant verification on a renewed session", () => {
  it("accepts a grant past the SIWE end up to the renewed end of the same session key", async () => {
    const now = realNow();
    const grant = await lapsedGrant(now);
    const result = await verifyTranscriptWriterGrant(inputOf(grant, renewalFor(grant.sessionDid, now + 3 * DAY)), grant);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.verified.expiresAt.getTime()).toBe(seconds(now + 2 * DAY) * 1000);
  });

  it("refuses it without a renewal, for another session key, past the renewed end or after the renewal ended", async () => {
    const now = realNow();
    const grant = await lapsedGrant(now);
    const other = await lapsedGrant(now);
    expect(await verifyTranscriptWriterGrant(inputOf(grant), grant)).toEqual({ ok: false, code: "session_expired" });
    expect(await verifyTranscriptWriterGrant(inputOf(grant, renewalFor(other.sessionDid, now + 3 * DAY)), grant))
      .toEqual({ ok: false, code: "session_expired" });
    expect(await verifyTranscriptWriterGrant(inputOf(grant, renewalFor(grant.sessionDid, now + DAY)), grant))
      .toEqual({ ok: false, code: "expiry_too_long" });
    expect(await verifyTranscriptWriterGrant(inputOf(grant, renewalFor(grant.sessionDid, now - 60_000)), grant))
      .toEqual({ ok: false, code: "session_expired" });
  });
});

async function withServer<T>(app: express.Express, run: (base: string) => Promise<T>): Promise<T> {
  const server: Server = app.listen(0);
  await once(server, "listening");
  try {
    return await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    const closing = once(server, "close");
    server.closeAllConnections();
    server.close();
    await closing;
  }
}

function appFor(grant: SignedTranscriptGrant, renewal: () => SessionRenewal | undefined) {
  const records = new Map<string, StoredDelegation>();
  const node = {
    computeDelegationCid: grant.computeDelegationCid,
    useDelegation: async () => ({ sql: { db: () => ({}) }, kv: { get: async () => ({ ok: true }) } }),
  } as unknown as TinyCloudNode;
  const store = {
    store: async (address: string, serialized: string, metadata: DelegationMetadata) => {
      records.set(address.toLowerCase(), { serialized, grantedAt: new Date().toISOString(), ...metadata });
    },
    load: async (address: string) => records.get(address.toLowerCase()) ?? null,
    remove: async (address: string) => { records.delete(address.toLowerCase()); },
  };
  const app = express();
  app.use("/api/delegations", createDelegationRouter({
    backendDid: grant.backendDid, configuredHost: grant.configuredHost, eligibility: () => true, node, store,
    authMiddleware: (req: Request, _res: Response, next: NextFunction) => {
      const current = renewal();
      req.user = { address: grant.address, ...(current ? { renewal: current } : {}) };
      next();
    },
  }));
  return { app, records };
}

const post = (base: string, body: Record<string, unknown>) => fetch(`${base}/api/delegations`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

describe("transcript-writer grant route on a renewed session", () => {
  it("takes the renewal from the bearer, stores it with the grant and keeps the grant active until the grant ends", async () => {
    const now = realNow();
    const grant = await lapsedGrant(now);
    let bearer: SessionRenewal | undefined;
    const { app, records } = appFor(grant, () => bearer);
    const body = { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature };
    await withServer(app, async (base) => {
      // No renewal on the bearer, and one smuggled in the body: refused.
      expect((await post(base, body)).status).toBe(400);
      expect((await post(base, { ...body, renewal: renewalFor(grant.sessionDid, now + 3 * DAY) })).status).toBe(400);
      // A renewal for another session key: refused.
      bearer = renewalFor("did:key:z6MkAnotherSessionKey", now + 3 * DAY);
      expect(await (await post(base, body)).json()).toEqual({ error: "session_expired" });
      expect(records.size).toBe(0);

      bearer = renewalFor(grant.sessionDid, now + 3 * DAY);
      const accepted = await post(base, body);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ status: "active", expiresAt: new Date(seconds(now + 2 * DAY) * 1000).toISOString(), verified: true, delivery: "enabled" });
      expect(JSON.parse(records.get(grant.address.toLowerCase())!.serialized)).toMatchObject({ renewal: bearer });

      // Status reads carry no renewal of their own: the stored one keeps the grant verified.
      bearer = undefined;
      const status = await (await fetch(`${base}/api/delegations/status`)).json();
      expect(status).toMatchObject({ status: "active", verified: true });
    });
  });

  it("drops a stored grant once its renewal has ended", async () => {
    const now = realNow();
    const grant = await lapsedGrant(now, now + 2 * HOUR);
    const { app, records } = appFor(grant, () => renewalFor(grant.sessionDid, now + 3 * DAY));
    await withServer(app, async (base) => {
      expect((await post(base, { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature })).status).toBe(200);
      const stored = records.get(grant.address.toLowerCase())!;
      // The renewal ends while the grant is still inside its own end: the stored grant no longer verifies.
      const lapsed = JSON.stringify({ ...JSON.parse(stored.serialized), renewal: renewalFor(grant.sessionDid, now - 60_000) });
      expect(await parseStoredGrant(grant.address, lapsed, grant, grant)).toEqual({ ok: false, code: "session_expired" });
      // And a malformed stored renewal is not trusted.
      const malformed = JSON.stringify({ ...JSON.parse(stored.serialized), renewal: { sessionDid: "not-a-did", end: 1 } });
      expect(await parseStoredGrant(grant.address, malformed, grant, grant)).toEqual({ ok: false, code: "unsupported_bundle_shape" });
    });
  });
});
