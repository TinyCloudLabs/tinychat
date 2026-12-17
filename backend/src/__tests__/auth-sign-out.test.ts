import { describe, expect, test } from "bun:test";
import express from "express";
import { createNonceStore } from "@tinyboilerplate/server";
import { createApiBodyParser } from "../body-parsing.js";
import { createAuthRouter } from "../routes/auth.js";
import { signOutBackend } from "../../../packages/client/src/auth.js";

const realFetch = globalThis.fetch;

async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(createApiBodyParser());
  app.use("/api/auth", createAuthRouter({
    nonceStore: createNonceStore(),
    privateKey: "test-private-key-material",
    frontendOrigins: ["https://tinycloud.one"],
  }));
  const server = await new Promise<import("http").Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const { port } = server.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("POST /api/auth/sign-out", () => {
  test("sets Cache-Control: no-store and Clear-Site-Data for cache and cookies by default", async () => {
    await withServer(async (baseUrl) => {
      const response = await realFetch(`${baseUrl}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "XMLHttpRequest" },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("clear-site-data")).toBe('"cache", "cookies"');
      expect(await response.json()).toEqual({ ok: true });
    });
  });

  test("includes storage in Clear-Site-Data when clearStorage is requested and signOutBackend succeeds", async () => {
    await withServer(async (baseUrl) => {
      const response = await realFetch(`${baseUrl}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "XMLHttpRequest" },
        body: JSON.stringify({ clearStorage: true }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("clear-site-data")).toBe('"cache", "cookies", "storage"');

      await expect(signOutBackend(baseUrl, { fetchImpl: realFetch })).resolves.toBeUndefined();
    });
  });
});
