import { describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createNonceStore } from "@tinyboilerplate/server";
import { createApiBodyParser } from "../body-parsing.js";
import type { RenewalVerifyConfig } from "../renewal-verify.js";
import { createAuthRouter } from "../routes/auth.js";
import { EraseStore } from "../services/erase-store.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const A = "0x7d033300000000000000000000000000000073f2";
const B = "0xb1b1b10000000000000000000000000000001111";

/** The part of a signed sign-in message the route reads: when it was issued. */
const siwe = (issuedAtMs: number) => `example.test wants you to sign in.\n\nIssued At: ${new Date(issuedAtMs).toISOString()}\nExpiration Time: 2099-01-01T00:00:00.000Z`;

/** A renewal request whose proof is junk: the erase check must answer before any proof is looked at. */
const body = (address: string, nonce: string, message: string) => ({
  address,
  nonce,
  delegation: { message, signature: "s", delegationCid: "c" },
  leaseAuthorization: "l",
  holderProof: "h",
  statusInvocation: "i",
});

async function withRouter<T>(
  store: EraseStore,
  run: (post: (address: string, options?: { nonceFor?: string; message?: string }) => Promise<{ status: number; error: unknown }>) => Promise<T>,
): Promise<T> {
  const nonceStore = createNonceStore();
  const app = express();
  app.use(createApiBodyParser());
  app.use(
    "/api/auth",
    createAuthRouter({
      nonceStore,
      privateKey: "synthetic-session-signing-key",
      frontendOrigins: ["https://app.example.test"],
      renewal: {} as RenewalVerifyConfig,
      erased: store,
    }),
  );
  const listening = Promise.withResolvers<Server>();
  const server = app.listen(0, () => listening.resolve(server));
  await listening.promise;
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    return await run(async (address, { nonceFor = address, message = siwe(Date.now()) } = {}) => {
      const nonce = nonceStore.generate(nonceFor);
      const response = await fetch(`${base}/api/auth/verify-renewal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body(address, nonce, message)),
      });
      return { status: response.status, error: ((await response.json()) as { error?: unknown }).error };
    });
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
}

describe("/api/auth/verify-renewal and an erased address", () => {
  const erasedAt = Date.parse("2026-11-12T12:00:00Z");
  async function erasedStore() {
    const store = new EraseStore(new MemoryEraseKv());
    await store.writeTombstone(A, erasedAt);
    return store;
  }

  test("a grant signed before the erase gets no renewed bearer, so an old device cannot sign itself back in", async () => {
    await withRouter(await erasedStore(), async (post) => {
      expect(await post(A, { message: siwe(erasedAt - 60_000) })).toEqual({ status: 401, error: "account_erased" });
      expect(await post(A, { message: siwe(erasedAt) })).toEqual({ status: 401, error: "account_erased" });
    });
  });

  test("a grant signed after the erase, for an account created again, reaches the proof check", async () => {
    await withRouter(await erasedStore(), async (post) => {
      const result = await post(A, { message: siwe(erasedAt + 60_000) });
      expect(result.status).toBe(401);
      expect(result.error).not.toBe("account_erased");
    });
  });

  test("a grant whose issue time cannot be read is refused while the tombstone lives", async () => {
    await withRouter(await erasedStore(), async (post) => {
      expect(await post(A, { message: "no issue time here" })).toEqual({ status: 401, error: "account_erased" });
    });
  });

  test("another address reaches the proof check as before", async () => {
    await withRouter(await erasedStore(), async (post) => {
      const result = await post(B, { message: siwe(erasedAt - 60_000) });
      expect(result.status).toBe(401);
      expect(result.error).not.toBe("account_erased");
    });
  });

  test("a nonce that is not valid is refused as one, so the erase state is not probed without it", async () => {
    await withRouter(await erasedStore(), async (post) => {
      expect(await post(A, { nonceFor: B, message: siwe(erasedAt - 60_000) })).toEqual({ status: 401, error: "invalid_nonce" });
    });
  });
});
