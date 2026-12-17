import { hkdfSync } from "node:crypto";
import { closeSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sealKeyFromDstack } from "./dstack-key";
import { PrivateFeedPosts } from "./feed-posts";
import { BOT_ID, botIdFor } from "./owner";
import { removeSealedRecord, sealedGrantStore } from "./secret-store";
import { lockStateDir } from "./state-lock";

const directory = (root: string) => join(root, "feed-posts-v1");

/** Account deletion also works with the private posts pilot off or dstack offline. */
export function eraseFeedPosts(root: string, owner: string) {
  const dir = directory(root);
  if (!existsSync(dir)) return;
  const lock = lockStateDir(dir, "feed_posts_locked");
  try { removeSealedRecord(dir, botIdFor(owner)); }
  finally { closeSync(lock); }
}

export async function startFeedPosts(
  root: string, owners: ReadonlySet<string>,
  sealKey: () => Promise<Uint8Array> = sealKeyFromDstack,
) {
  const dir = directory(root);
  const material = await sealKey();
  const key = new Uint8Array(hkdfSync("sha256", material, "", "tinychat-bots private feed posts v1", 32));
  material.fill(0);
  let lock: number | undefined;
  try {
    lock = lockStateDir(dir, "feed_posts_locked");
    const store = sealedGrantStore(dir, key);
    const posts = new PrivateFeedPosts({
      ...store,
      load() {
        // A truncated envelope must not reset an owner's posting rules to their defaults.
        const entries = store.load();
        const loaded = new Set(entries.map(entry => entry.id));
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(".json")) continue;
          const id = name.slice(0, -5);
          if (BOT_ID.test(id) && !loaded.has(id)) entries.push({ id, botId: id });
        }
        return entries;
      },
    }, owners);
    return {
      posts,
      stop() {
        posts.stop();
        key.fill(0);
        if (lock !== undefined) closeSync(lock);
        lock = undefined;
      },
    };
  } catch (error) {
    key.fill(0);
    if (lock !== undefined) closeSync(lock);
    throw error;
  }
}
