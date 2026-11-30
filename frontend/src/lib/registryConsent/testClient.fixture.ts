// A fake of the SDK surface TC-3547 touches: `ensureOwnerRegistryRecord()` takes no arguments and answers one of the
// four outcomes the SDK documents.
import { afterEach, beforeEach } from "bun:test";
import type { OwnerRegistryRecordState, RegistryPublishClient, RegistryPublishOutcome, RegistryRepairClient, RegistryRepairOutcome } from "./adapter";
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
 * A fake of the repair surface (adapter.ts): `inspectOwnerRegistryRecord()` answers `state` and
 * `repairOwnerRegistryRecord()` answers `outcome`, both without arguments. `did` defaults to OWNER_DID.
 */
export function fakeRepairSdk(state: OwnerRegistryRecordState = "incomplete", outcome: RegistryRepairOutcome = "repaired", did = OWNER_DID) {
  const log: string[] = [];
  const client = {
    did,
    async inspectOwnerRegistryRecord(...args: unknown[]): Promise<OwnerRegistryRecordState> {
      log.push(`inspect(${args.length})`);
      return state;
    },
    async repairOwnerRegistryRecord(...args: unknown[]): Promise<RegistryRepairOutcome> {
      log.push(`repair(${args.length})`);
      return outcome;
    },
  } satisfies RegistryRepairClient;
  return { client, log };
}

/**
 * A fake of the full registry SDK surface (both publish and repair methods).
 */
export function fakeRegistrySdk(
  state: OwnerRegistryRecordState = "complete",
  repairOutcome: RegistryRepairOutcome = "repaired",
  publishOutcome: RegistryPublishOutcome = "published",
  did = OWNER_DID,
) {
  const calls: unknown[][] = [];
  const log: string[] = [];
  const client = {
    did,
    async ensureOwnerRegistryRecord(...args: unknown[]): Promise<RegistryPublishOutcome> {
      calls.push(args);
      log.push("ensure");
      return publishOutcome;
    },
    async inspectOwnerRegistryRecord(...args: unknown[]): Promise<OwnerRegistryRecordState> {
      log.push(`inspect(${args.length})`);
      return state;
    },
    async repairOwnerRegistryRecord(...args: unknown[]): Promise<RegistryRepairOutcome> {
      log.push(`repair(${args.length})`);
      return repairOutcome;
    },
  } satisfies RegistryPublishClient & RegistryRepairClient;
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
