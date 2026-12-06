import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { isSafeKvKey } from "./brief";

export const MAX_FEED_HTML_BODY_BYTES = 524_288; // 512 KiB

export class FeedBodyTooLargeError extends Error {
  constructor() {
    super("Document exceeds size limit.");
    this.name = "FeedBodyTooLargeError";
  }
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const UTF8_ENCODER = new TextEncoder();

export async function readFeedBody(
  tcw: TinyCloudWeb,
  expectedSpace: string,
  rawKey: string,
  signal: AbortSignal,
): Promise<string> {
  const key = rawKey.trim();
  if (!isSafeKvKey(key)) throw new Error("Document unavailable");
  if (tcw.spaceId !== expectedSpace || signal.aborted) throw new Error("Document unavailable");

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });

  let res: unknown;
  try {
    res = await Promise.race([tcw.kv.get(key), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }

  if (tcw.spaceId !== expectedSpace || signal.aborted) throw new Error("Document unavailable");
  if (!res || typeof res !== "object" || !("ok" in res) || (res as { ok?: unknown }).ok !== true) {
    throw new Error("Document unavailable");
  }

  const outerData = (res as { data?: unknown }).data;
  const payload =
    outerData && typeof outerData === "object" && "data" in outerData
      ? (outerData as { data?: unknown }).data
      : outerData;

  let text: string;
  if (typeof payload === "string") {
    text = payload;
  } else if (payload instanceof Uint8Array) {
    if (payload.byteLength > MAX_FEED_HTML_BODY_BYTES) throw new FeedBodyTooLargeError();
    text = UTF8_DECODER.decode(payload);
  } else {
    throw new Error("Document unavailable");
  }

  if (UTF8_ENCODER.encode(text).length > MAX_FEED_HTML_BODY_BYTES) {
    throw new FeedBodyTooLargeError();
  }
  return text;
}
