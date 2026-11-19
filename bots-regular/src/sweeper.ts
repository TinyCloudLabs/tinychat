// Deletes sandboxes nobody used for the TTL, awake or asleep, with their snapshots. A bot's own sandbox goes when the
// retention sweep deletes the bot (bots/src/retention.ts); this one catches any the service lost track of. An awake
// sandbox in use is touched every BOTS_REGULAR_TOUCH_MS, and a sleeping one counts from when it went to sleep.

import type { SandboxProvider } from "./provider";

/** Returns the ids it deleted. A failed delete is logged and tried again on the next sweep. */
export async function sweepSandboxes(provider: SandboxProvider, ttlMs: number, now = Date.now()): Promise<string[]> {
  const deleted: string[] = [];
  for (const { id, lastUsedMs } of await provider.list()) {
    if (now - lastUsedMs < ttlMs) continue;
    try {
      await provider.destroy(id);
      deleted.push(id);
      console.log(JSON.stringify({ bots: "sandbox_swept", sandbox: id, last_used: new Date(lastUsedMs).toISOString() }));
    } catch (error) {
      console.warn(JSON.stringify({ bots: "sandbox_sweep_failed", sandbox: id, error: String(error).slice(0, 300) }));
    }
  }
  return deleted;
}
