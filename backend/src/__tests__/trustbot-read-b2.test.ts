import { describe, expect, test } from "bun:test";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { APP_ID } from "@tinyboilerplate/core";
import type { SessionRenewal } from "@tinyboilerplate/server";
import type { DelegatedAccess } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { privateKeyToAccount } from "viem/accounts";
import { verifyTranscriptWriterGrant } from "../delegation-verify.js";
import { createTrustBotReadsRouter } from "../routes/trustbot-reads.js";
import { areaResources, type ReadArea } from "../trustbot-reads/areas.js";
import {
  PRIMARY_READ_GRANT_MAX_MS,
  ReadGrantRefused,
  TELEGRAM_READ_GRANT_MAX_MS,
  TrustBotReadGrants,
  type ReadGrantStore,
} from "../trustbot-reads/grants.js";
import { computeDelegationCid, makeSignedTranscriptGrant, type TranscriptAtt } from "./helpers/transcript-grant.js";

const HOST = "http://127.0.0.1:9137";
const READER_DID = `did:pkh:eip155:1:0x${"33".repeat(20)}`;
const OWNER_KEY = `0x${"22".repeat(32)}` as const;
const OWNER_ADDRESS = privateKeyToAccount(OWNER_KEY).address;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 22, 12, 0, 0);

const memoryStore = (): ReadGrantStore & { values: Map<string, string> } => {
  const values = new Map<string, string>();
  return {
    values,
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
};

function attFor(address: string, areas: readonly ReadArea[]): TranscriptAtt {
  const att: TranscriptAtt = {};
  for (const resource of areaResources(areas)) {
    const space = makePkhSpaceId(address, 1, resource.space ?? "applications");
    const uri = `${space}/${resource.service}/${resource.path}`;
    att[uri] = Object.fromEntries(resource.actions.map(action => [action, [{}]]));
  }
  return att;
}

async function mintGrant(
  areas: readonly ReadArea[],
  opts: { expMs: number; sessionExpMs?: number; now?: number },
) {
  const now = opts.now ?? NOW;
  const signed = await makeSignedTranscriptGrant({
    privateKey: OWNER_KEY,
    now,
    audience: READER_DID,
    att: attFor(OWNER_ADDRESS, areas),
    expirationTime: new Date(opts.sessionExpMs ?? now + 120 * DAY).toISOString(),
    expiresAt: Math.floor(opts.expMs / 1000),
  });
  return {
    envelope: { serialized: signed.serialized, siwe: signed.siwe, signature: signed.signature },
    sessionDid: signed.sessionDid,
  };
}

describe("TrustBot primary 90-day grants, persistent disabledAreas, and verified session renewal", () => {
  test("accepts 90-day primary grants, refuses >90d, and keeps Telegram strictly capped at 30 days", async () => {
    const store = memoryStore();
    const reader = {
      did: READER_DID,
      computeDelegationCid,
      useDelegation: async () => ({}) as DelegatedAccess,
    };
    const primary = new TrustBotReadGrants({
      reader, store, host: HOST, sealSecret: new Uint8Array(32).fill(7), now: () => NOW,
      activate: async () => ({}) as DelegatedAccess,
    });
    const telegram = new TrustBotReadGrants({
      reader, store, host: HOST, areas: ["telegram"], maxLifetimeMs: TELEGRAM_READ_GRANT_MAX_MS,
      keyPrefix: "trustbot/telegram/", sealSecret: new Uint8Array(32).fill(9), now: () => NOW,
      activate: async () => ({}) as DelegatedAccess,
    });

    expect(PRIMARY_READ_GRANT_MAX_MS).toBe(90 * DAY);
    expect(TELEGRAM_READ_GRANT_MAX_MS).toBe(30 * DAY);

    // 90-day combined grant for meetings + feed_chats succeeds in one call.
    const g90 = await mintGrant(["meetings", "feed_chats"], { expMs: NOW + 90 * DAY });
    const status90 = await primary.enableAreas(OWNER_ADDRESS, ["meetings", "feed_chats"], g90.envelope);
    expect(status90.areas).toEqual({ meetings: "on", feed_chats: "on", files: "off" });
    expect(status90.disabledAreas ?? []).toEqual([]);
    expect(status90.expiresAt).toBe(NOW + 90 * DAY);

    // 91-day primary grant is refused.
    const g91 = await mintGrant(["meetings", "feed_chats"], { expMs: NOW + 91 * DAY });
    await expect(primary.enable(OWNER_ADDRESS, "meetings", g91.envelope)).rejects.toMatchObject({ code: "expiry_too_long" });

    // 30-day Telegram grant succeeds, 31-day Telegram grant is refused.
    const tg30 = await mintGrant(["telegram"], { expMs: NOW + 30 * DAY });
    const statusTg30 = await telegram.enable(OWNER_ADDRESS, "telegram", tg30.envelope);
    expect(statusTg30.areas).toEqual({ telegram: "on" });
    const tg31 = await mintGrant(["telegram"], { expMs: NOW + 31 * DAY });
    await expect(telegram.enable(OWNER_ADDRESS, "telegram", tg31.envelope)).rejects.toMatchObject({ code: "expiry_too_long" });
  });

  test("transcript-writer policy stays strictly capped at 90 days in delegation-verify (TC-4601)", async () => {
    const space = makePkhSpaceId(OWNER_ADDRESS, 1, "applications");
    const signed = await makeSignedTranscriptGrant({
      privateKey: OWNER_KEY,
      now: NOW,
      audience: READER_DID,
      expirationTime: new Date(NOW + 120 * DAY).toISOString(),
      expiresAt: Math.floor((NOW + 91 * DAY) / 1000),
      att: {
        [`${space}/sql/${APP_ID}/connectors`]: { "tinycloud.sql/read": [{}], "tinycloud.sql/write": [{}] },
        [`${space}/kv/${APP_ID}/connectors/tinycloud-transcriber/`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] },
      },
    });
    const res = await verifyTranscriptWriterGrant(
      {
        serialized: signed.serialized,
        siwe: signed.siwe,
        signature: signed.signature,
        address: OWNER_ADDRESS,
        backendDid: READER_DID,
        configuredHost: HOST,
        now: NOW,
        policy: "transcript-writer",
      },
      { computeDelegationCid },
    );
    expect(res).toEqual({ ok: false, code: "expiry_too_long" });
  });

  test("disabling both primary areas retains disabledAreas even when areas is empty and clears on re-enable", async () => {
    const store = memoryStore();
    const primary = new TrustBotReadGrants({
      reader: { did: READER_DID, computeDelegationCid, useDelegation: async () => ({}) as DelegatedAccess },
      store, host: HOST, sealSecret: new Uint8Array(32).fill(4), now: () => NOW,
      activate: async () => ({}) as DelegatedAccess,
    });

    const both = await mintGrant(["meetings", "feed_chats"], { expMs: NOW + 90 * DAY });
    await primary.enableAreas(OWNER_ADDRESS, ["meetings", "feed_chats"], both.envelope);

    const afterOne = await primary.disable(OWNER_ADDRESS, "meetings");
    expect(afterOne.areas).toEqual({ meetings: "off", feed_chats: "on", files: "off" });
    expect(afterOne.disabledAreas).toEqual(["meetings"]);

    const afterBoth = await primary.disable(OWNER_ADDRESS, "feed_chats");
    expect(afterBoth.areas).toEqual({ meetings: "off", feed_chats: "off", files: "off" });
    expect(afterBoth.disabledAreas).toEqual(["meetings", "feed_chats"]);
    expect(afterBoth.grantCid).toBeNull();
    expect(afterBoth.expiresAt).toBeNull();
    // Record persists across reloads with empty active areas.
    expect((await primary.status(OWNER_ADDRESS)).disabledAreas).toEqual(["meetings", "feed_chats"]);
    await expect(primary.access(OWNER_ADDRESS, "meetings")).rejects.toBeInstanceOf(ReadGrantRefused);

    // Re-enabling meetings removes only meetings from disabledAreas.
    const meetingsOnly = await mintGrant(["meetings"], { expMs: NOW + 30 * DAY });
    const reenabled = await primary.enable(OWNER_ADDRESS, "meetings", meetingsOnly.envelope);
    expect(reenabled.areas).toEqual({ meetings: "on", feed_chats: "off", files: "off" });
    expect(reenabled.disabledAreas).toEqual(["feed_chats"]);
  });

  test("verified renewal extends sessionAuthorityEnd across enable, access, and bulk route; forged body renewal is ignored", async () => {
    let now = NOW;
    const store = memoryStore();
    const primary = new TrustBotReadGrants({
      reader: { did: READER_DID, computeDelegationCid, useDelegation: async () => ({}) as DelegatedAccess },
      store, host: HOST, sealSecret: new Uint8Array(32).fill(5), now: () => now,
      activate: async () => ({}) as DelegatedAccess,
    });

    // Original SIWE expires at NOW + 5 days, but verified renewal extends to NOW + 90 days.
    const g60 = await mintGrant(["meetings", "feed_chats"], { expMs: NOW + 60 * DAY, sessionExpMs: NOW + 5 * DAY });
    const renewal: SessionRenewal = { sessionDid: g60.sessionDid, end: Math.floor((NOW + 90 * DAY) / 1000) };

    // Without verified renewal, a 60d grant exceeds the 5d SIWE expiration.
    await expect(primary.enableAreas(OWNER_ADDRESS, ["meetings", "feed_chats"], g60.envelope)).rejects.toMatchObject({ code: "expiry_too_long" });

    // With verified renewal, the 60d grant succeeds and stays valid past the original 5d SIWE expiration.
    const enabled = await primary.enableAreas(OWNER_ADDRESS, ["meetings", "feed_chats"], g60.envelope, renewal);
    expect(enabled.expiresAt).toBe(NOW + 60 * DAY);
    now = NOW + 10 * DAY;
    await expect(primary.access(OWNER_ADDRESS, "meetings")).resolves.toBeDefined();

    // Route test: PUT /bulk uses req.user.renewal and ignores forged body renewal; rejects telegram.
    let currentRenewal: SessionRenewal | undefined;
    const app = express();
    app.use("/api/bots/main/reads", createTrustBotReadsRouter({
      grants: primary,
      config: {
        serviceUrl: "http://bots.local",
        serviceSecret: "s".repeat(32),
        accountAllowed: () => true,
        postTimeoutMs: 10_000,
        fetchImpl: (async () => new Response(JSON.stringify({ areas: [] }), { status: 200 })) as typeof fetch,
      },
      auth: (req, _res, next) => {
        req.user = { address: OWNER_ADDRESS, sessionId: "s", ...(currentRenewal ? { renewal: currentRenewal } : {}) };
        next();
      },
    }));
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // Forged body renewal is ignored when req.user.renewal is absent -> 400 invalid_grant.
      const g70 = await mintGrant(["meetings", "feed_chats"], { now, expMs: now + 70 * DAY, sessionExpMs: now + 5 * DAY });
      const forgedRenewal: SessionRenewal = { sessionDid: g70.sessionDid, end: Math.floor((now + 90 * DAY) / 1000) };
      const forged = await fetch(`http://127.0.0.1:${port}/api/bots/main/reads/bulk`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, areas: ["meetings", "feed_chats"], grant: g70.envelope, renewal: forgedRenewal }),
      });
      expect(forged.status).toBe(400);

      // Telegram rejected on /bulk.
      const tgAttempt = await fetch(`http://127.0.0.1:${port}/api/bots/main/reads/bulk`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, areas: ["telegram"], grant: g70.envelope }),
      });
      expect(tgAttempt.status).toBe(400);

      // Authenticated req.user.renewal succeeds on /bulk.
      currentRenewal = forgedRenewal;
      const ok = await fetch(`http://127.0.0.1:${port}/api/bots/main/reads/bulk`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, areas: ["meetings", "feed_chats"], grant: g70.envelope }),
      });
      expect(ok.status).toBe(200);
      const body = await ok.json() as { areas: Record<string, string>; disabledAreas?: string[] };
      expect(body.areas.meetings).toBe("on");
      expect(body.areas.feed_chats).toBe("on");
      expect(body.disabledAreas ?? []).toEqual([]);
    } finally {
      server.close();
    }
  });
});
