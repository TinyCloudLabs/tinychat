import { hkdfSync } from "node:crypto";
import { closeSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sealKeyFromDstack } from "./dstack-key";
import { FeedTaskScheduler, type FeedTaskWorker } from "./feed-tasks";
import type { Gateway } from "./gateway";
import type { MeetingDesk } from "./meeting-reads";
import { botIdFor, OWNER_DID } from "./owner";
import { removeSealedRecord, sealedGrantStore } from "./secret-store";
import { lockStateDir } from "./state-lock";

export function feedTaskOwners(env: Record<string, string | undefined>) {
  const values = (raw?: string) => new Set((raw ?? "").toLowerCase().split(",").map(value => value.trim()));
  const accounts = values(env.BOTS_TEST_ACCOUNTS);
  const owners = new Set<string>();
  for (const address of values(env.BOTS_FEED_TASK_ACCOUNTS)) {
    const owner = "did:pkh:eip155:1:" + address;
    if (OWNER_DID.test(owner) && (accounts.has("*") || accounts.has(address))) owners.add(owner);
  }
  return owners;
}

export function privateFeedWorker(
  gateway: Pick<Gateway, "feedBrief">, reads: Pick<MeetingDesk, "scheduledFeed" | "scheduledMeetings">,
  now = Date.now,
): FeedTaskWorker {
  return {
    async run(owner, task, signal) {
      // The backend verifies the owner's actual grant on each query, including every agent's database.
      const { meetingQuery } = task;
      const read = () => meetingQuery === undefined
        ? reads.scheduledFeed(owner) : reads.scheduledMeetings(owner, meetingQuery);
      const evidence = await read();
      signal.throwIfAborted();
      const time = new Intl.DateTimeFormat("en-US", { timeZone: task.zone, dateStyle: "full", timeStyle: "short" }).format(now());
      const text = evidence === null ? "No matching excerpts found in the recent saved meetings checked."
        : await gateway.feedBrief(owner, `Local date and time: ${time} (${task.zone}).\nAssignment: ${task.prompt}`,
          evidence, signal, meetingQuery === undefined ? "feed" : "meetings");
      // Verify through the node again, including standing reads. A local status flag can't prove
      // the data is still readable. Discard changed snapshots as well and retry with fresh input.
      signal.throwIfAborted();
      if (evidence !== await read()) throw new Error("feed_changed");
      return text;
    },
  };
}

export const schedulesDir = (root: string) => join(root, "feed-tasks-v1");

/** Removal needs no decryption key, including on a release with scheduled reviews switched off. */
export function eraseFeedTasks(root: string, owner: string) {
  const dir = schedulesDir(root);
  if (!existsSync(dir)) return;
  const lock = lockStateDir(dir, "feed_tasks_locked");
  try { removeSealedRecord(dir, botIdFor(owner)); }
  finally { closeSync(lock); }
}

export async function startFeedTasks(
  root: string, owners: ReadonlySet<string>, worker: FeedTaskWorker,
  sealKey: () => Promise<Uint8Array> = sealKeyFromDstack, now = Date.now,
) {
  const dir = schedulesDir(root);
  const material = await sealKey();
  const key = new Uint8Array(hkdfSync("sha256", material, "", "tinychat-bots feed tasks v1", 32));
  material.fill(0);
  const lock = lockStateDir(dir, "feed_tasks_locked");
  try {
    const scheduler = new FeedTaskScheduler(sealedGrantStore(dir, key), owners, worker, now);
    const tick = () => void scheduler.tick().catch(() => console.error(JSON.stringify({ gateway: "feed_tasks", outcome: "store_failed" })));
    const timer = setInterval(tick, 15_000);
    timer.unref();
    tick();
    return {
      scheduler,
      stop() {
        clearInterval(timer);
        scheduler.stop();
        key.fill(0);
        closeSync(lock);
      },
    };
  } catch (error) {
    closeSync(lock);
    throw error;
  }
}
