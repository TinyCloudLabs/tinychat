import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express, { type RequestHandler } from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createTrustBotReadsRouter } from "../routes/trustbot-reads.js";
import type { BotsConfig } from "../routes/bots.js";
import type { ReadStatus, TrustBotReadGrants } from "../trustbot-reads/grants.js";

const address = `0x${"ab".repeat(20)}`;
const serviceDid = "did:key:z6Mktestservice";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const baseStatus = (overrides: Partial<ReadStatus["areas"]> = {}): ReadStatus => ({
  areas: { meetings: "on", feed: "off", chat: "off", files: "off", telegram: "off", ...overrides },
  grantCid: "bafy-main",
  expiresAt: "2027-01-01T00:00:00.000Z",
} as ReadStatus);

describe("trustbot-reads parallel owner queries", () => {
  let server: Server;
  let base = "";
  let statusGate = deferred<ReadStatus>();
  let telegramGate = deferred<ReadStatus>();
  let renewalGate = deferred<Record<string, unknown>>();
  let started: string[] = [];

  beforeAll(async () => {
    const auth: RequestHandler = (req, _res, next) => {
      req.user = { address, expiresAt: Date.now() + 60_000 } as typeof req.user;
      next();
    };
    const grants = {
      serviceDid,
      status: () => { started.push("grants.status"); return statusGate.promise; },
      renewalStatus: () => { started.push("grants.renewalStatus"); return renewalGate.promise; },
    } as unknown as TrustBotReadGrants;
    const telegramGrants = {
      serviceDid,
      status: () => { started.push("telegramGrants.status"); return telegramGate.promise; },
    } as unknown as TrustBotReadGrants;
    const config = {
      serviceUrl: "http://bots.test",
      serviceSecret: "s",
      postTimeoutMs: 1000,
      accountAllowed: (who: string) => who === address,
    } as BotsConfig;
    const app = express();
    app.use("/api/bots/main/reads", createTrustBotReadsRouter({ grants, telegramGrants, config, auth }));
    server = app.listen(0);
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server.close());

  test("GET / starts grants.status and telegramGrants.status concurrently", async () => {
    started = [];
    statusGate = deferred<ReadStatus>();
    telegramGate = deferred<ReadStatus>();

    const req = fetch(`${base}/api/bots/main/reads`);
    await new Promise((r) => setTimeout(r, 20));
    expect(started.sort()).toEqual(["grants.status", "telegramGrants.status"]);

    statusGate.resolve(baseStatus());
    telegramGate.resolve({
      ...baseStatus({ telegram: "on" }),
      grantCid: "bafy-tg",
      expiresAt: "2027-02-01T00:00:00.000Z",
    });

    const res = await req;
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.serviceDid).toBe(serviceDid);
    expect((body.areas as Record<string, string>).meetings).toBe("on");
    expect((body.areas as Record<string, string>).telegram).toBe("on");
    expect(body.telegramGrantCid).toBe("bafy-tg");
  });

  test("GET /renewal starts renewalStatus, grants.status, and telegramGrants.status concurrently", async () => {
    started = [];
    statusGate = deferred<ReadStatus>();
    telegramGate = deferred<ReadStatus>();
    renewalGate = deferred<Record<string, unknown>>();

    const req = fetch(`${base}/api/bots/main/reads/renewal`);
    await new Promise((r) => setTimeout(r, 20));
    expect(started.sort()).toEqual(["grants.renewalStatus", "grants.status", "telegramGrants.status"]);

    renewalGate.resolve({ due: false });
    statusGate.resolve(baseStatus());
    telegramGate.resolve(baseStatus({ telegram: "off" }));

    const res = await req;
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.due).toBe(false);
    expect(body.serviceDid).toBe(serviceDid);
    expect((body.areas as Record<string, string>).meetings).toBe("on");
    expect((body.areas as Record<string, string>).telegram).toBe("off");
  });
});
