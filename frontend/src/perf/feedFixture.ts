/**
 * Unified Phase 0 Feed performance fixture and local-copy seeder.
 * Debug and CI fixture builds only; excluded from production and release builds.
 */
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import { FROZEN_SITREP_RECORDS, SITREP_CONTEXT } from "@/feed/sitrep.fixtures";
import { accountCacheKey, readLocal, writeLocal } from "@/lib/localFirst/localCache";
import { readExoMarks } from "@/lib/perfMarks";

export const DEFAULT_PERF_ACCOUNT = "did:pkh:eip155:1:0x000000000000000000000000000000000000feed";

const AGENTS = ["Holden", "Naomi", "Amos", "Alex", "Bobbie", "Drummer"] as const;
const BASE_MS = Date.parse("2026-12-03T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

function sourceOf(index: number): HomeFeedEntry["source"] {
  const label = AGENTS[index % AGENTS.length]!;
  const slug = label.toLowerCase();
  return {
    sourceId: `agent-${slug}`,
    agentDid: `did:key:synthetic-${slug}`,
    label,
    output: { spaceId: "perf-space", database: `xyz.tinycloud.tinychat/feed_output_${slug}` },
    responses: { spaceId: "perf-space", database: `xyz.tinycloud.tinychat/feed_responses_${slug}` },
  };
}

function brief(index: number) {
  return {
    title: `Brief ${index}`,
    markdown: `# Brief ${index}\n\n${"Some **context** with a [link](https://example.test). ".repeat(30)}\n\n- one\n- two\n- three\n`,
  };
}

function plain(index: number, needs: boolean, revision: number): HomeFeedEntry {
  const source = sourceOf(index);
  const cardId = `plain-${index}`;
  const createdAt = iso(BASE_MS - index * 7 * 60_000 + revision * 1000);
  const replies = revision > 1
    ? Array.from({ length: revision - 1 }, (_, replyIndex) => ({
      text: `Reply ${replyIndex + 1} on ${cardId}`,
      at: iso(BASE_MS - index * 60_000 + replyIndex * 1000),
    }))
    : undefined;
  return {
    source,
    state: {
      card: {
        cardId,
        revision,
        issuanceId: `iss-${cardId}-${revision}`,
        kind: needs ? "ask" : "progress",
        needsResponse: needs,
        title: `${needs ? "Decide" : "Update"}: synthetic item ${index} for TC-${4000 + index}`,
        body: `Body of card ${index}. ${"This explains the trade-off and next reversible step. ".repeat(4)}`,
        urgency: index % 3,
        createdAt,
        ...(needs
          ? {
            choices: [
              { id: "a", label: "Approve the reversible option" },
              { id: "b", label: "Hold for now" },
              { id: "c", label: "Ask for more detail" },
            ],
          }
          : {}),
        payload: {
          summary: `Synthetic summary ${index}: what the agent needs and why now.`,
          project: `project-${index % 5}`,
          priority: index % 6,
          ...(needs ? { recommend: "a" } : {}),
          ...(index % 4 === 0 ? { deadline: iso(BASE_MS + (index + 1) * 3_600_000) } : {}),
          ...(index % 2 === 0 ? { brief: brief(index) } : {}),
          ...(replies ? { render: "thread", replies } : {}),
          source: { label: "Source", url: `https://example.test/s/${index}` },
          report: { label: "Full report", url: `https://example.test/r/${index}` },
        },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: source.sourceId, cardId, revision, issuanceId: `iss-${cardId}-${revision}` },
  };
}

function typed(index: number, needs: boolean): HomeFeedEntry {
  const source = sourceOf(index);
  const targetKind = needs ? (index % 3 === 0 ? "approval" : "ask") : (index % 2 ? "ship" : "work");
  const template = FROZEN_SITREP_RECORDS.find((record) => record.kind === targetKind)!;
  const record: Record<string, unknown> = {
    ...structuredClone(template),
    id: `${template.kind}-${index}`,
    title: `Typed ${template.kind} ${index}`,
    from: source.label,
    context: SITREP_CONTEXT,
    createdAt: iso(BASE_MS - index * 7 * 60_000),
    updatedAt: iso(BASE_MS - index * 7 * 60_000),
    post: `Typed post ${index}: decide the next reversible step.`,
  };
  if (template.kind === "work") record.askIds = [`ask-${index - 1}`];
  const cardId = `typed-${index}`;
  return {
    source,
    state: {
      card: {
        cardId,
        revision: 1,
        issuanceId: `iss-${cardId}`,
        kind: String(template.kind),
        needsResponse: needs,
        title: String(record.title),
        body: String(record.body),
        urgency: 2,
        createdAt: String(record.createdAt),
        payload: { sitrep: { version: 1, record } },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: source.sourceId, cardId, revision: 1, issuanceId: `iss-${cardId}` },
  };
}

export type PerfMix = "plain" | "typed" | "mixed";

/** Builds a synthetic snapshot mixing plain and typed sitrep cards with history revisions. */
export function buildSnapshot(needs: number, updates: number, mix: PerfMix | string): HomeFeedSnapshot {
  const entries: HomeFeedEntry[] = [];
  const historicalEntries: HomeFeedEntry[] = [];
  const total = needs + updates;
  for (let i = 0; i < total; i += 1) {
    const isNeed = i < needs;
    const useTyped = mix === "typed" || (mix === "mixed" && i % 2 === 1);
    if (useTyped) {
      entries.push(typed(i, isNeed));
      continue;
    }
    const revisions = i % 4 === 0 ? 3 : 1;
    for (let rev = 1; rev < revisions; rev += 1) historicalEntries.push(plain(i, isNeed, rev));
    entries.push(plain(i, isNeed, revisions));
  }
  return { entries, historicalEntries, settings: { defaultSelector: "both" } } as HomeFeedSnapshot;
}

export function localFeedSnapshotKey(account: string = DEFAULT_PERF_ACCOUNT): string {
  return accountCacheKey(account, "home-feed");
}

/** Seeds the `tinycloud-home-local` IndexedDB store under `accountCacheKey(account, "home-feed")`. */
export async function seedLocalFeedSnapshot(account: string, snapshot: HomeFeedSnapshot): Promise<void> {
  await writeLocal(localFeedSnapshotKey(account), { snapshot, sources: [] });
}

/** Reads the seeded snapshot back from `tinycloud-home-local`. */
export async function readLocalFeedSnapshot(account: string): Promise<HomeFeedSnapshot | null> {
  const entry = await readLocal<{ snapshot?: HomeFeedSnapshot } | HomeFeedSnapshot>(localFeedSnapshotKey(account));
  if (!entry) return null;
  const value = entry.value as { snapshot?: HomeFeedSnapshot };
  return value && "snapshot" in value && value.snapshot ? value.snapshot : (entry.value as HomeFeedSnapshot);
}

function waitForFeedFirstPaint(timeoutMs = 15_000): Promise<void> {
  if (readExoMarks().some((mark) => mark.name === "exo:feed-first-paint")) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      globalThis.removeEventListener?.("exo:feed-first-paint", finish);
      clearTimeout(timer);
      resolve();
    };
    globalThis.addEventListener?.("exo:feed-first-paint", finish);
    const timer = setTimeout(finish, timeoutMs);
  });
}

export interface PerfSourceOptions {
  mode?: "device-copy" | "sweep";
  account?: string;
  network?: "deferred" | "immediate" | "none";
  remoteUrl?: string;
}

/** Creates a synthetic `HomeFeedSource` supporting both sweep benchmarking and 0-network gates. */
export function perfSource(snapshot: HomeFeedSnapshot, options: PerfSourceOptions = {}) {
  const mode = options.mode ?? "sweep";
  const account = options.account ?? DEFAULT_PERF_ACCOUNT;
  const network = options.network ?? (mode === "device-copy" ? "deferred" : "none");
  const listeners = new Set<() => void>();
  let loads = 0;

  const source: HomeFeedSource = {
    async load() {
      loads += 1;
      if (options.remoteUrl && network !== "none") {
        if (network === "deferred") await waitForFeedFirstPaint();
        try {
          await fetch(options.remoteUrl, { mode: "cors" });
        } catch {
          // A held or stubbed remote request still keeps the rendered device copy intact.
        }
      }
      return structuredClone(snapshot);
    },
    ...(mode === "device-copy" ? { cached: () => readLocalFeedSnapshot(account) } : {}),
    async saveResponse(_entry, response) {
      return { ...response, sequence: 1 } as never;
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };

  return {
    source,
    notify: () => {
      for (const listener of listeners) listener();
    },
    loads: () => loads,
  };
}
