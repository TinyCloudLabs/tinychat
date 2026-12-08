import { describe, expect, test } from "bun:test";
import express from "express";
import {
  biometricsMatchTokenConfigFromEnv,
  createBiometricsMatchTokenHandler,
} from "../routes/biometrics-match-token.js";

async function postMatchToken(router: express.Router) {
  const app = express();
  app.post("/bio/match-token", router);
  const server = app.listen(0, "127.0.0.1");
  try {
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}/bio/match-token`, { method: "POST" });
    return { status: res.status, headers: res.headers, body: await res.json() };
  } finally {
    server.close();
  }
}

describe("biometricsMatchTokenConfigFromEnv", () => {
  test("returns disabled when PRIVATE_CLOUD_BIOMETRICS_API_KEY is unset", () => {
    expect(biometricsMatchTokenConfigFromEnv({})).toEqual({ enabled: false });
  });

  test("falls back to PRIVATE_CLOUD_TRANSCRIPTION_API_URL and enforces distinct API keys", () => {
    const cfg = biometricsMatchTokenConfigFromEnv({
      PRIVATE_CLOUD_TRANSCRIPTION_API_URL: "http://127.0.0.1:4200",
      PRIVATE_CLOUD_TRANSCRIPTION_API_KEY: "tc_live_transcribe",
      PRIVATE_CLOUD_BIOMETRICS_API_KEY: "tc_live_bio",
    });
    expect(cfg).toEqual({ enabled: true, baseUrl: "http://127.0.0.1:4200", apiKey: "tc_live_bio" });

    expect(() =>
      biometricsMatchTokenConfigFromEnv({
        PRIVATE_CLOUD_TRANSCRIPTION_API_URL: "http://127.0.0.1:4200",
        PRIVATE_CLOUD_TRANSCRIPTION_API_KEY: "tc_live_same",
        PRIVATE_CLOUD_BIOMETRICS_API_KEY: "tc_live_same",
      }),
    ).toThrow(/distinct/);
  });
});

describe("POST /api/transcriber/private-cloud/biometrics/match-token", () => {
  test("returns 503 no-store when unconfigured", async () => {
    const res = await postMatchToken(createBiometricsMatchTokenHandler({ config: { enabled: false } }));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toMatchObject({ error: { code: "biometrics_unconfigured" } });
  });

  test("mints short-lived tcbm_* capability from PTX and rebuilds response strictly", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
      return new Response(JSON.stringify({
        token: "tcbm_abc.def",
        expires_at: "2026-12-08T13:05:00.000Z",
        ttl_seconds: 300,
        unexpected: "dropped",
      }), { status: 201, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const res = await postMatchToken(createBiometricsMatchTokenHandler({
      config: { enabled: true, baseUrl: "http://127.0.0.1:4200", apiKey: "tc_live_bio" },
      fetchImpl: fakeFetch,
    }));
    expect(seenUrl).toBe("http://127.0.0.1:4200/v1/biometrics/voiceprint/match-token");
    expect(seenAuth).toBe("Bearer tc_live_bio");
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toEqual({
      ptx_origin: "http://127.0.0.1:4200",
      token: "tcbm_abc.def",
      expires_at: "2026-12-08T13:05:00.000Z",
      ttl_seconds: 300,
    });
  });

  test("relays 404 biometrics_disabled cleanly and masks other upstream errors as 502", async () => {
    const disabled = await postMatchToken(createBiometricsMatchTokenHandler({
      config: { enabled: true, baseUrl: "http://127.0.0.1:4200", apiKey: "tc_live_bio" },
      fetchImpl: (async () => new Response(JSON.stringify({ error: "biometrics_disabled" }), { status: 404 })) as unknown as typeof fetch,
    }));
    expect(disabled.status).toBe(404);
    expect(disabled.body).toMatchObject({ error: { code: "biometrics_disabled" } });

    const broken = await postMatchToken(createBiometricsMatchTokenHandler({
      config: { enabled: true, baseUrl: "http://127.0.0.1:4200", apiKey: "tc_live_bio" },
      fetchImpl: (async () => new Response("secret internal error", { status: 500 })) as unknown as typeof fetch,
    }));
    expect(broken.status).toBe(502);
    expect(JSON.stringify(broken.body)).not.toContain("secret internal error");
  });
});
