import { afterEach, expect, test } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import { issueSessionToken } from "@tinyboilerplate/server";

import { RECOVERY_JOB_LIST_LIMIT } from "../../../frontend/src/lib/privateCloud";
import { createAuthMiddleware } from "../middleware/auth.js";
import { createPrivateCloudTranscriptionRouter } from "../routes/private-cloud-transcription.js";
import type { PtxRequest } from "../services/private-cloud-transcription.js";

const SESSION_KEY = "synthetic-session-signing-key";
const TENANT_KEY = "synthetic-tenant-signing-key";
const ADDRESS = "0xAaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAA";
const MOUNT = "/api/transcriber/private-cloud";
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => error ? reject(error) : resolve());
    await promise;
    server = undefined;
  }
});

test("frontend recovery inventory limit is accepted and a larger limit is rejected without contacting PTX", async () => {
  const requests: PtxRequest[] = [];
  const app = express();
  app.use(MOUNT, createAuthMiddleware(SESSION_KEY), createPrivateCloudTranscriptionRouter({
    tenantKey: TENANT_KEY,
    client: {
      async request(request) {
        requests.push(request);
        return { status: 200, body: { object: "list", data: [] }, retryAfter: null };
      },
    },
    log: () => {},
  }));
  const { promise, resolve } = Promise.withResolvers<Server>();
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  server = await promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const base = `http://127.0.0.1:${address.port}${MOUNT}`;
  const headers = { Authorization: `Bearer ${(await issueSessionToken(ADDRESS, SESSION_KEY)).token}` };

  const accepted = await fetch(`${base}/transcriptions?limit=${RECOVERY_JOB_LIST_LIMIT}`, { headers });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ transcriptions: [] });
  expect(requests.map((request) => request.path)).toEqual([`/v1/transcriptions?limit=${RECOVERY_JOB_LIST_LIMIT}`]);

  const rejected = await fetch(`${base}/transcriptions?limit=${RECOVERY_JOB_LIST_LIMIT + 1}`, { headers });
  expect(rejected.status).toBe(400);
  expect((await rejected.json()).error.code).toBe("invalid_request");
  expect(requests).toHaveLength(1);
});
