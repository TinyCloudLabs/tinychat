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

/** A renewal request whose proof is junk: the erase check must answer before any proof is looked at. */
const body = (address: string, nonce: string) => ({
  address,
  nonce,
  delegation: { message: "m", signature: "s", delegationCid: "c" },
  leaseAuthorization: "l",
  holderProof: "h",
  statusInvocation: "i",
});

async function withRouter<T>(
  store: EraseStore,
  run: (post: (address: string, nonceFor?: string) => Promise<{ status: number; error: unknown }>) => Promise<T>,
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
    return await run(async (address, nonceFor = address) => {
      const nonce = nonceStore.generate(nonceFor);
      const response = await fetch(`${base}/api/auth/verify-renewal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body(address, nonce)),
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
  test("an erased address gets no renewed bearer, so an old device cannot sign itself back in", async () => {
    const store = new EraseStore(new MemoryEraseKv());
    await store.writeTombstone(A, Date.now());
    await withRouter(store, async (post) => {
      expect(await post(A)).toEqual({ status: 401, error: "account_erased" });
    });
  });

  test("another address reaches the proof check as before", async () => {
    const store = new EraseStore(new MemoryEraseKv());
    await store.writeTombstone(A, Date.now());
    await withRouter(store, async (post) => {
      const result = await post(B);
      expect(result.status).toBe(401);
      expect(result.error).not.toBe("account_erased");
    });
  });

  test("a nonce that is not valid is still refused as one, so the erase state is not probed without it", async () => {
    const store = new EraseStore(new MemoryEraseKv());
    await store.writeTombstone(A, Date.now());
    await withRouter(store, async (post) => {
      expect(await post(A, B)).toEqual({ status: 401, error: "invalid_nonce" });
    });
  });
});
