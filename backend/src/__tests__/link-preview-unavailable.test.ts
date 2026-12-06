import type { Server } from "node:http";
import { describe, expect, test } from "bun:test";
import express from "express";
import { issueSessionToken } from "@tinyboilerplate/server";
import { createAuthMiddleware } from "../middleware/auth.js";
import { createLinkPreviewUnavailableRouter } from "../routes/link-preview.js";

const SESSION_KEY = "synthetic-link-preview-unavailable-key";

describe("link preview is switched off", () => {
  test("a signed-in POST gets 503 and never reads or fetches the page; an anonymous POST still gets 401", async () => {
    const app = express();
    app.use("/api/link-preview", createAuthMiddleware(SESSION_KEY), createLinkPreviewUnavailableRouter());
    const server = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, () => resolve(instance));
    });
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    try {
      const anonymous = await fetch(`${base}/api/link-preview`, { method: "POST" });
      expect(anonymous.status).toBe(401);

      const { token } = await issueSessionToken("0x1111111111111111111111111111111111111111", SESSION_KEY);
      const started = performance.now();
      const res = await fetch(`${base}/api/link-preview`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ url: "https://example.com/article" }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "link_preview_unavailable", message: "Preview unavailable." });
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});
