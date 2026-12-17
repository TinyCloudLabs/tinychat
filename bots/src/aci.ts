// Model receipt audit using the same ACI connection and verdict contract as TC-2196 / tinychat #623.
import { connectAci } from "@phala/aci-verifier/runtime";
import type { AciConnection } from "@phala/aci-verifier/runtime";
import { DEFAULT_PROVIDER, providerAttested, type ProviderKind } from "./providers/index";

/** Receipts kept per bot for the history archive; the oldest are dropped past this, never failing a model call. */
export const MAX_RECEIPTS_PER_BOT = 64;

export interface BotAciOptions {
  /**
   * Keep each call's receipt for `take` (the history archive's provenance). Off, receipts are audited and dropped:
   * nothing drains them when history is off, and the audit itself never depends on keeping them.
   */
  retainReceipts?: boolean;
}

export class BotAci {
  #connection: Promise<AciConnection> | undefined;
  readonly #receipts = new Map<string, unknown[]>();
  readonly #retain: boolean;
  constructor(readonly origin: string, readonly connect = connectAci, options: BotAciOptions = {}) {
    if (origin !== "https://tee.redpill.ai") throw new Error("invalid_aci_origin");
    this.#retain = options.retainReceipts ?? true;
  }
  take(botId: string): unknown[] {
    const receipts = this.#receipts.get(botId) ?? [];
    this.#receipts.delete(botId);
    return receipts;
  }
  async fetch(botId: string, url: string, init: RequestInit, archive = true): Promise<Response> {
    this.#connection ??= this.connect({ baseURL: this.origin + "/v1", serving: { requireVerified: true, requireReceipt: true }, receiptHistorySize: 1000 })
      .then(aci => { if (aci.identity.transcript.verdict.verified !== true) throw new Error("aci_identity_unverified"); return aci; })
      .catch(error => { this.#connection = undefined; throw error; });
    const aci = await this.#connection;
    const upstream = new AbortController();
    const abort = () => upstream.abort(init.signal?.reason);
    if (init.signal?.aborted) abort();
    else init.signal?.addEventListener("abort", abort, { once: true });
    let response: Response;
    try { response = await aci.fetch(url, { ...init, signal: upstream.signal }); }
    catch (error) { init.signal?.removeEventListener("abort", abort); throw error; }
    if (!response.ok) { init.signal?.removeEventListener("abort", abort); return response; }
    const receiptId = response.headers.get("x-receipt-id");
    const record = (verified: boolean) => {
      if (!archive || !this.#retain) return;
      const receipts = this.#receipts.get(botId) ?? [];
      // A bot whose receipts are never drained (history granted to no one) must not start failing its calls.
      if (receipts.length >= MAX_RECEIPTS_PER_BOT) receipts.splice(0, receipts.length - MAX_RECEIPTS_PER_BOT + 1);
      receipts.push({ receiptId: receiptId ?? null, verified }); this.#receipts.set(botId, receipts);
    };
    if (!receiptId || !response.body) { upstream.abort(); init.signal?.removeEventListener("abort", abort); record(false); await response.body?.cancel(); throw new Error("model_receipt_missing"); }
    // Buffer before handing a complete model response to OMP. This also prevents unverified tool execution.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const verified = async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 8 * 1024 * 1024) throw new Error("model_response_limit");
        chunks.push(chunk.value);
      }
      let timer: Timer | undefined;
      try {
        const audit = await Promise.race([aci.verifyReceipt(receiptId), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("model_receipt_timeout")), 5000);
        })]);
        if (init.signal?.aborted || audit.transcript.verdict.verified !== true) throw new Error("model_receipt_unverified");
      } finally { clearTimeout(timer); }
      const text = Buffer.concat(chunks).toString("utf8");
      if (response.headers.get("content-type")?.includes("text/event-stream") && !/(?:^|\n)data:\s*\[DONE\](?:\r?\n|$)/.test(text)) throw new Error("model_response_incomplete");
      record(true);
      // No upstream verification frame is an authority signal. OMP sees only audited model protocol data.
      const body = text.split(/\r?\n\r?\n/).filter(frame => {
        if (/^event:\s*tinycloud\.receipt-verification\s*$/m.test(frame)) return false;
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n");
        try { const parsed = JSON.parse(data); return !Object.hasOwn(parsed, "receipt_verification"); } catch { return true; }
      }).join("\n\n");
      return body;
    } catch (error) { upstream.abort(error); record(false); await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); init.signal?.removeEventListener("abort", abort); }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void verified().then(text => { controller.enqueue(new TextEncoder().encode(text)); controller.close(); }, error => controller.error(error));
      },
      cancel(reason) { upstream.abort(reason); return reader.cancel(reason); },
    });
    return new Response(stream, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } });
  }
}

/**
 * The gateway's model attestation. With TinyCloud's hosted model, every call is attested and its receipt audited,
 * whether or not history is on. The owner's own provider or a local model (`kind`) has nothing to attest, and neither
 * has the loopback mock that BOTS_TEST_UPSTREAM_URL allows (config.ts; never set in a CVM). Any other origin throws
 * `invalid_aci_origin`, so the gateway does not start.
 */
export function gatewayAci(
  upstream: string,
  options: { kind?: ProviderKind; history: boolean; connect?: typeof connectAci },
): BotAci | undefined {
  if (!providerAttested(options.kind ?? DEFAULT_PROVIDER) || isLoopbackMock(upstream)) return undefined;
  return new BotAci(upstream, options.connect ?? connectAci, { retainReceipts: options.history });
}

function isLoopbackMock(upstream: string): boolean {
  const url = URL.parse(upstream);
  return url?.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}
