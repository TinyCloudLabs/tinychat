// TC-1441: the X-TinyCloud-NonPrivate-OptIn header goes only with an explicit Powerful (AssemblyAI) choice, and only on
// the two calls that hand audio to AssemblyAI.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createHostedAssemblyAiClient, NON_PRIVATE_OPT_IN_HEADER, NON_PRIVATE_OPT_IN_VALUE } from "./assemblyai";
import { uploadNonPrivateOptIn } from "@/capture/upload/useUploadDeps";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// A token per client: a capabilities answer is shared by the clients of one session.
let sessions = 0;

function client(nonPrivateOptIn?: () => boolean) {
  const token = `tok-${++sessions}`;
  const calls: { method: string; url: string; headers: Record<string, string> }[] = [];
  const c = createHostedAssemblyAiClient({
    backendUrl: "https://api.example",
    sessionStore: { getToken: () => token, isExpired: () => false },
    sleep: async () => {},
    nonPrivateOptIn,
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), url, headers: init.headers as Record<string, string> });
      if (url.endsWith("/capabilities")) return json(200, { hosted: true, max_bytes: 1, part_size: 1, content_types: [], daily_bytes_remaining: 1 });
      if (url.endsWith("/hosted/uploads")) return json(201, { upload_id: "up1", part_size: 1024 * 1024, expires_at: "x" });
      if (url.endsWith("/hosted/transcripts")) return json(202, { upload_id: "up1", status: "submitted", id: "aah1.a.b" });
      if (url.includes("/hosted/uploads/up1") && init.method === "GET") return json(200, { status: "submitted", id: "aah1.a.b" });
      return new Response(null, { status: 204 });
    }) as never,
  });
  const optedIn = (method: string, suffix: string) =>
    calls.filter((call) => call.method === method && call.url.endsWith(suffix)).map((call) => call.headers[NON_PRIVATE_OPT_IN_HEADER]);
  return { c, calls, optedIn };
}

async function sendEverything(c: ReturnType<typeof client>["c"]) {
  await c.capabilities();
  await c.createUpload(10, "audio/mp4", "note-1");
  await c.upload(new Blob([new Uint8Array(10)]), { contentType: "audio/mp4" });
  await c.uploadState("up1");
  await c.createTranscript("up1", { speakerLabels: true });
}

describe("non-private opt-in header", () => {
  test("is the agreed name and value", () => {
    expect([NON_PRIVATE_OPT_IN_HEADER, NON_PRIVATE_OPT_IN_VALUE]).toEqual(["X-TinyCloud-NonPrivate-OptIn", "assemblyai-explicit-v1"]);
  });

  test("is never sent without an opt-in predicate", async () => {
    const { c, calls } = client();
    await sendEverything(c);
    expect(calls.length).toBeGreaterThan(4);
    for (const call of calls) expect(call.headers[NON_PRIVATE_OPT_IN_HEADER]).toBeUndefined();
  });

  test("is never sent while the user has not agreed", async () => {
    const { c, calls } = client(() => false);
    await sendEverything(c);
    for (const call of calls) expect(call.headers[NON_PRIVATE_OPT_IN_HEADER]).toBeUndefined();
  });

  test("once agreed, goes only on create upload and submit transcript", async () => {
    const { c, calls, optedIn } = client(() => true);
    await sendEverything(c);
    expect(optedIn("POST", "/hosted/uploads")).toEqual([NON_PRIVATE_OPT_IN_VALUE, NON_PRIVATE_OPT_IN_VALUE]);
    expect(optedIn("POST", "/hosted/transcripts")).toEqual([NON_PRIVATE_OPT_IN_VALUE]);
    const others = calls.filter((call) => !(call.method === "POST" && /\/hosted\/(uploads|transcripts)$/.test(call.url)));
    expect(others.map((call) => `${call.method} ${call.url.replace("https://api.example/api/transcriber/assemblyai", "")}`)).toEqual(
      expect.arrayContaining(["GET /capabilities", "PUT /hosted/uploads/up1/parts/0", "GET /hosted/uploads/up1"]),
    );
    for (const call of others) expect(call.headers[NON_PRIVATE_OPT_IN_HEADER]).toBeUndefined();
  });

  test("the agreement is read at each call, so a later consent takes effect without a new client", async () => {
    let agreed = false;
    const { c, optedIn } = client(() => agreed);
    await c.createUpload(10, "audio/mp4");
    agreed = true;
    await c.createUpload(10, "audio/mp4");
    expect(optedIn("POST", "/hosted/uploads")).toEqual([undefined, NON_PRIVATE_OPT_IN_VALUE]);
  });
});

describe("who vouches for the opt-in", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");

  test("hosted voice notes send it only with the account's stored Powerful consent", () => {
    expect(read("voiceNotes/hostedVoiceNotes.ts")).toContain("createHostedAssemblyAiClient({ backendUrl, sessionStore, nonPrivateOptIn: () => consented() })");
  });

  test("uploads send it from the runner's client, whose Powerful jobs start only behind the Powerful consent", () => {
    expect(uploadNonPrivateOptIn()).toBe(true);
    expect(read("../capture/upload/useUploadDeps.ts")).toContain("nonPrivateOptIn: uploadNonPrivateOptIn");
    const panel = read("../chat/AudioUploadPanel.tsx");
    // Every new upload starts through requestPowerful, which runs `start` for Powerful only after the confirmation.
    expect(panel).toContain("requestPowerful(engine, start);");
    expect(read("../chat/PowerfulUploadConsent.tsx")).toContain('if (engine !== "assemblyai" || agreed) { start(); return; }');
  });
});
