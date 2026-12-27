// §E.6 — LedgerFlusher: async shadow-push of usage records to the credit ledger.
// enqueue() is synchronous and cheap — never blocks serving.
// The flush is a background timer; a ledger outage grows the outbox and never
// touches the request path (spec constraint #4).

export interface LedgerUsageRecord {
  record_id: string;
  account: string;
  window_start: number;
  window_kind: "utc_day" | "anchored_week" | "calendar_month";
  credits: number;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  occurred_at: number;
  signed_token_count: string | null;
}

/** `record_id` is optional: pass the reply's execution id so a replayed enqueue is the same record at the ledger. */
export type LedgerUsageRecordInput = Omit<LedgerUsageRecord, "record_id"> & { record_id?: string };

const OUTBOX_CAP = 5000;
const FLUSH_INTERVAL_MS = 5000;
const FLUSH_SIZE_TRIGGER = 50;

export class LedgerFlusher {
  private outbox: LedgerUsageRecord[] = [];
  private readonly retained = new Set<string>();
  private readonly attempted = new Set<string>();
  private completedUploads = 0;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private readonly serviceUrl: string;
  private readonly serviceSecret: string;

  constructor(serviceUrl: string, serviceSecret: string) {
    this.serviceUrl = serviceUrl.replace(/\/$/, "");
    this.serviceSecret = serviceSecret;
  }

  enqueue(record: LedgerUsageRecordInput, authoritative = false): void {
    const recordId = record.record_id ?? crypto.randomUUID();
    if (authoritative) this.retained.add(recordId);
    else if (this.outbox.length - this.retained.size >= OUTBOX_CAP) {
      console.warn(
        `[ledger-flusher] outbox at cap (${OUTBOX_CAP}); dropping oldest record`,
      );
      const [dropped] = this.outbox.splice(this.outbox.findIndex(entry => !this.retained.has(entry.record_id)), 1);
      this.attempted.delete(dropped.record_id);
    }
    this.outbox.push({ ...record, record_id: recordId });
    if (this.outbox.length >= FLUSH_SIZE_TRIGGER) {
      this.flush().catch((err) => {
        console.error("[ledger-flusher] size-trigger flush error:", err);
      });
    }
  }

  get uploadRevision(): number {
    return this.completedUploads;
  }

  unsubmittedUsage(account: string, kind: LedgerUsageRecord["window_kind"], start: number): { credits: number; uncertain: boolean } {
    let credits = 0;
    let uncertain = false;
    for (const row of this.outbox) {
      if (row.window_start !== start || row.window_kind !== kind || row.account.toLowerCase() !== account) continue;
      if (this.attempted.has(row.record_id)) uncertain = true;
      else credits += row.credits;
    }
    return { credits, uncertain };
  }

  async flush(): Promise<void> {
    if (this.flushing || this.outbox.length === 0) return;
    this.flushing = true;
    try {
      const batch = this.outbox.slice(0, OUTBOX_CAP);
      for (const row of batch) this.attempted.add(row.record_id);
      const reportId = crypto.randomUUID();
      let res: Response;
      try {
        res = await fetch(`${this.serviceUrl}/api/usage/ingest`, {
          method: "POST",
          signal: AbortSignal.timeout(10000),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.serviceSecret}`,
          },
          body: JSON.stringify({ report_id: reportId, records: batch }),
        });
      } catch (err) {
        console.warn("[ledger-flusher] flush failed (network):", err);
        return;
      }
      if (res.ok) {
        const batchIds = new Set(batch.map((r) => r.record_id));
        this.outbox = this.outbox.filter((r) => !batchIds.has(r.record_id));
        for (const id of batchIds) {
          this.retained.delete(id);
          this.attempted.delete(id);
        }
        this.completedUploads++;
      } else {
        console.warn(`[ledger-flusher] flush failed (HTTP ${res.status})`);
      }
    } finally {
      this.flushing = false;
    }
  }

  start(): void {
    if (this.intervalId !== null) return;
    this.intervalId = setInterval(() => {
      this.flush().catch((err) => {
        console.error("[ledger-flusher] interval flush error:", err);
      });
    }, FLUSH_INTERVAL_MS);
    const id = this.intervalId as unknown as { unref?: () => void };
    id.unref?.();
  }

  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  get outboxSize(): number {
    return this.outbox.length;
  }
}
