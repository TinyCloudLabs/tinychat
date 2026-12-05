import { afterEach, expect, test } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import { issueSessionToken } from "@tinyboilerplate/server";

import { createAuthMiddleware } from "../middleware/auth.js";
import { createPrivateCloudTranscriptionRouter } from "../routes/private-cloud-transcription.js";
import { tenantRefFor, type PtxRequest } from "../services/private-cloud-transcription.js";

const SESSION_KEY = "synthetic-session-signing-key";
const TENANT_KEY = "synthetic-tenant-signing-key";
const ADDRESS_A = "0xAaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAA";
const ADDRESS_B = "0xBbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBB";
const ATTEMPT = "ABCDEF12-3456-7890-ABCD-EF1234567890";
const ID = "trn_0123456789ABCDEFGHJKMNPQRS";
const PATH = "/api/transcriber/private-cloud/transcriptions/by-idempotency-key";
const requests: PtxRequest[] = [];
let server: Server | undefined;

afterEach(async () => {
  requests.length = 0;
  if (server) {
    const closing = server;
    server = undefined;
    closing.closeAllConnections();
    const { promise, resolve } = Promise.withResolvers<void>();
    closing.close(() => resolve());
    await promise;
  }
});

async function start() {
  const ownerRef = tenantRefFor(TENANT_KEY, ADDRESS_A);
  const job = {
    id: ID,
    object: "transcription",
    status: "awaiting_upload",
    content_type: "audio/mpeg",
    byte_size: 10,
    language: null,
    channel_mode: "mixed",
    channel_labels: ["Voice note"],
    duration_seconds: null,
    channels: null,
    progress: { stage: "awaiting_upload", queue_position: null, regions_completed: 0, regions_total: 0 },
    retention: { audio: "not_received", audio_deleted_at: null, transcript_expires_at: null, transcript_deleted_at: null },
    error: null,
    created_at: "2026-09-29T10:00:00.000Z",
    upload_deadline_at: "2026-09-29T12:00:00.000Z",
    uploaded_at: null,
    tenant_ref: ownerRef,
    capability: "secret",
  };
  const app = express();
  app.use("/api/transcriber/private-cloud", createAuthMiddleware(SESSION_KEY), createPrivateCloudTranscriptionRouter({
    tenantKey: TENANT_KEY,
    client: {
      async request(request) {
        requests.push(request);
        if (request.path !== "/v1/transcriptions/by-idempotency-key") throw new Error("Unexpected PTX path");
        if (request.tenantRef !== ownerRef) return { status: 404, body: { error: { code: "transcription_not_found" } }, retryAfter: null };
        return { status: 200, body: job, retryAfter: null };
      },
    },
    log: () => {},
  }));
  const { promise, resolve } = Promise.withResolvers<Server>();
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  server = await promise;
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function get(base: string, address: string | null, key?: string) {
  const headers: Record<string, string> = {};
  if (address) headers.Authorization = `Bearer ${(await issueSessionToken(address, SESSION_KEY)).token}`;
  if (key !== undefined) headers["Idempotency-Key"] = key;
  const response = await fetch(`${base}${PATH}`, { headers });
  const body: { id?: string; status?: string; tenant_ref?: string; capability?: string; error: { code: string; message: string } } = await response.json();
  return { status: response.status, body, cache: response.headers.get("cache-control") };
}

test("retrieves only the signed-in tenant's job by the normalized idempotency key", async () => {
  const base = await start();
  const owned = await get(base, ADDRESS_A, ATTEMPT);
  expect(owned.status).toBe(200);
  expect(owned.body.id).toBe(ID);
  expect(owned.body.status).toBe("awaiting_upload");
  expect(owned.body.tenant_ref).toBeUndefined();
  expect(owned.body.capability).toBeUndefined();
  expect(owned.cache).toBe("no-store");
  expect(requests[0]).toMatchObject({ method: "GET", path: "/v1/transcriptions/by-idempotency-key", tenantRef: tenantRefFor(TENANT_KEY, ADDRESS_A), idempotencyKey: `tc:${ATTEMPT.toLowerCase()}` });
  expect(requests[0]!.maxBytes).toBe(64 * 1024);

  const other = await get(base, ADDRESS_B, ATTEMPT);
  expect(other.status).toBe(404);
  expect(other.body.error.code).toBe("transcription_not_found");
  expect(other.body.error.message).toBe("No such transcription.");
  expect(requests[1]!.tenantRef).toBe(tenantRefFor(TENANT_KEY, ADDRESS_B));
});

test("refuses absent or malformed keys and unauthenticated callers without reaching PTX", async () => {
  const base = await start();
  for (const key of [undefined, "not-a-uuid", "tc:abcdef12-3456-7890-abcd-ef1234567890"]) {
    const response = await get(base, ADDRESS_A, key);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("invalid_idempotency_key");
  }
  expect((await get(base, null, ATTEMPT)).status).toBe(401);
  expect(requests).toHaveLength(0);
});
