import { expect, test, vi } from "bun:test";
import { createFetchPtxPut } from "./voiceNoteTranscription";

test("a 15-minute stored stereo MP3 upload stays open through PTX's accepted minimum transfer time", async () => {
  const base64 = Buffer.alloc(14_400_000).toString("base64");
  const original = globalThis.setTimeout;
  let timeoutMs = 0;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    timeoutMs = Number(delay);
    return original(handler, delay, ...args);
  }) as typeof setTimeout);
  try {
    const put = createFetchPtxPut(async () => Response.json({ status: "queued" }, { status: 201 }));
    const result = await put({ url: "https://ptx.example/uploads/test", capability: "tcu_test", contentType: "audio/mpeg",
      base64, correlationId: "test" });
    expect(result.status).toBe(201);
    expect(timeoutMs).toBeGreaterThan(14_400_000 / 32_768 * 1_000 + 60_000);
    expect(timeoutMs).toBeLessThanOrEqual(1_980_000);
  } finally { spy.mockRestore(); }
});
