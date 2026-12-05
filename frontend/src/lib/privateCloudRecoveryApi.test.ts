import { expect, test } from "bun:test";
import { createPrivateCloudApi } from "./privateCloud";

const ID = "trn_01J8Z3K4M5N6P7Q8R9S0T1V2W3";
const ATTEMPT = "16c1090b-9fd0-4507-8458-451ddc82a509";
const sessionStore = { getToken: () => "test-token", isExpired: () => false } as never;

test("recovery queries the maximum owner inventory and preserves retention expiry", async () => {
  const requests: string[] = [];
  const api = createPrivateCloudApi("https://backend.example", { sessionStore, fetchImpl: async (url) => {
    requests.push(String(url));
    return Response.json({ transcriptions: [{ id: ID, status: "completed", retention: { transcript_expires_at: "2026-12-03T15:00:00.000Z" } }] });
  } });
  expect((await api.list(100))[0]?.retention?.transcript_expires_at).toBe("2026-12-03T15:00:00.000Z");
  expect(requests).toEqual(["https://backend.example/api/transcriber/private-cloud/transcriptions?limit=100"]);
});

test("a durable attempt key reads only its tenant-scoped job without creating a job", async () => {
  const requests: { url: string; method: string | undefined; key: string | null }[] = [];
  const api = createPrivateCloudApi("https://backend.example", { sessionStore, fetchImpl: async (url, init) => {
    requests.push({ url: String(url), method: init?.method, key: new Headers(init?.headers).get("Idempotency-Key") });
    return Response.json({ id: ID, status: "queued" });
  } });
  expect((await api.byIdempotencyKey(ATTEMPT)).id).toBe(ID);
  expect(requests).toEqual([{ url: "https://backend.example/api/transcriber/private-cloud/transcriptions/by-idempotency-key",
    method: "GET", key: ATTEMPT }]);
});
