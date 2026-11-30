// A fake of the SDK surface TC-3547 touches: `ensureOwnerRegistryRecord()` takes no arguments and answers one of the
// four outcomes the SDK documents.
import { afterEach, beforeEach } from "bun:test";
import type { RegistryPublishClient, RegistryPublishOutcome } from "./adapter";
import { createDismissedStore, type DismissedStore } from "./dismissed";

/** A localStorage stand-in, so a test never touches the shared default store. */
export function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}
export function memoryDismissedStore(): DismissedStore {
  const storage = memoryStorage();
  return createDismissedStore(() => storage);
}

export const OWNER_DID = "did:pkh:eip155:1:0x00000000000000000000000000000000000abcd1";

export function fakeSdk(outcome: RegistryPublishOutcome = "published") {
  const calls: unknown[][] = [];
  const log: string[] = [];
  const client = {
    did: OWNER_DID,
    async ensureOwnerRegistryRecord(...args: unknown[]): Promise<RegistryPublishOutcome> {
      calls.push(args);
      log.push("ensure");
      return outcome;
    },
  } satisfies RegistryPublishClient;
  return { client, calls, log };
}

/**
 * Turn the publish kill switch (publishFlag.ts) on for every test in the calling file, and put the build's value back
 * after each. The flow is off by default; the files that check the flow itself call this at their top level.
 */
export function enableRegistryPublishForTests(): void {
  let saved: string | undefined;
  beforeEach(() => {
    saved = import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH;
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
  });
  afterEach(() => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = saved;
  });
}
