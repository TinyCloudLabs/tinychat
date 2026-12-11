// TC-1441: completeChat (summaries, speaker naming, memory extraction, compaction) returns only a reply the backend
// verified came from the private enclave; anything else rejects with private_response_unverified and saves nothing.
import { afterEach, describe, expect, test } from "bun:test";

import { completeChat, PRIVATE_RESPONSE_UNVERIFIED, streamChat } from "./chatApi";
import { completeExtractionChat } from "./extractionChat";
import { chatComplete } from "./meetingSummary/summaryChat";
import { chatReadings } from "./speakerNaming/namingChat";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const sessionStore = { getToken: () => "token", isExpired: () => false, clear: () => {} } as never;
const content = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
const receipt = (status: string) => `event: tinycloud.receipt-verification\ndata: ${JSON.stringify({ status })}\n\n`;
const DONE = "data: [DONE]\n\n";
// What /api/chat sends when the receipt audit fails after bytes were streamed (backend chat.ts).
const STREAMED_UNVERIFIED = content("\n\nThis response could not be verified.");

function serve(...frames: string[]) {
  globalThis.fetch = (async () => new Response(frames.join(""), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
}
const ask = (extra: Partial<Parameters<typeof completeChat>[0]> = {}) =>
  completeChat({ backendUrl: "http://backend.test", sessionStore, model: "z-ai/glm-5.2", messages: [{ role: "user", content: "hi" }], ...extra });

describe("completeChat receipt verification", () => {
  test("a verified reply is returned, and the caller's own receipt listener still runs", async () => {
    serve(content("Hello"), content(" there"), receipt("verified"), DONE);
    const seen: string[] = [];
    expect(await ask({ onReceiptVerification: (status) => seen.push(status) })).toBe("Hello there");
    expect(seen).toEqual(["verified"]);
  });

  test("a stream that ends without the verification event rejects", async () => {
    serve(content("Hello"), DONE);
    await expect(ask()).rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
  });

  test("an empty stream without the event rejects too (no silent empty save)", async () => {
    serve(DONE);
    await expect(ask()).rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
  });

  test("the backend's streamed-then-unverified warning is never returned as a reply", async () => {
    serve(content("Hello"), STREAMED_UNVERIFIED, DONE);
    await expect(ask()).rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
  });

  test("a failed or malformed verification event rejects, even next to a verified one", async () => {
    for (const frames of [
      [content("x"), receipt("failed"), DONE],
      [content("x"), receipt("unverified"), DONE],
      [content("x"), "event: tinycloud.receipt-verification\ndata: not-json\n\n", DONE],
      [content("x"), receipt("failed"), receipt("verified"), DONE],
    ]) {
      serve(...frames);
      const rejected: unknown[] = [];
      await expect(ask({ onReceiptRejected: (status) => rejected.push(status) })).rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
      expect(rejected).toHaveLength(1);
    }
  });

  test("provider-shaped receipt fields in data frames do not count as verification", async () => {
    serve(content("x"), `data: ${JSON.stringify({ receipt_verification: { status: "verified" } })}\n\n`, DONE);
    await expect(ask()).rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
  });

  test("a throwing caller listener does not turn a verified reply into a failure", async () => {
    serve(content("ok"), receipt("verified"), DONE);
    expect(await ask({ onReceiptVerification: () => { throw new Error("listener"); } })).toBe("ok");
  });

  test("the visible streaming path is unchanged: text still streams without the event", async () => {
    serve(content("Reply"), DONE);
    const yielded: string[] = [];
    for await (const text of streamChat({ backendUrl: "http://backend.test", sessionStore, model: "z-ai/glm-5.2", messages: [] })) yielded.push(text);
    expect(yielded).toEqual(["Reply"]);
  });
});

describe("background callers fail closed on an unverified reply", () => {
  test("meeting summaries reject (the runner shows unavailable and writes nothing)", async () => {
    serve(content('{"summary":"x"}'), DONE);
    await expect(chatComplete("http://backend.test", sessionStore)([{ role: "user", content: "s" }], { maxTokens: 10, signal: new AbortController().signal }))
      .rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
  });

  test("speaker naming drops unverified readings and is not mistaken for a paywall", async () => {
    serve(content("S1: Ada"), DONE);
    expect(await chatReadings("http://backend.test", sessionStore)([{ role: "user", content: "n" }], new AbortController().signal))
      .toEqual({ replies: [], paywall: false, errors: ["unverified", "unverified", "unverified"] });
  });

  test("speaker naming keeps verified readings", async () => {
    serve(content("S1: Ada"), receipt("verified"), DONE);
    const { replies } = await chatReadings("http://backend.test", sessionStore)([{ role: "user", content: "n" }], new AbortController().signal);
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.every((reply) => reply === "S1: Ada")).toBe(true);
  });

  test("memory extraction rejects", async () => {
    serve(content("[]"), DONE);
    await expect(completeExtractionChat({ backendUrl: "http://backend.test", sessionStore, model: "z-ai/glm-5.2", messages: [], maxTokens: 10 }))
      .rejects.toThrow(PRIVATE_RESPONSE_UNVERIFIED);
  });
});
