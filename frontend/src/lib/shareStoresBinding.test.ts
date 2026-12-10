import { afterEach, beforeEach, expect, test } from "bun:test";
import { afterFeedFirst, markFeedFresh, noteScreen, resetLanesForTests } from "./localFirst/requestLanes";
import { bindShareStores, resetShareStoresForTests, type ShareStoreDeps, type ShareStoreSpace } from "./shareStoresBinding";

const space = { did: "did:pkh:eip155:1:0xabc", kv: {} } as unknown as ShareStoreSpace;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

type Load = ShareStoreDeps["load"];
const loads = (calls: string[]): Load => async () => ({ bindNativeShares: (s) => { calls.push(`native:${s ? "bind" : "clear"}`); } });

function harness(load?: (calls: string[]) => Load) {
  const calls: string[] = [];
  const failures: unknown[] = [];
  const loadOnce = (load ?? loads)(calls);
  const deps: Partial<ShareStoreDeps> = {
    load: () => { calls.push("load"); return loadOnce(); },
    bindSharedWithMe: async (s) => { calls.push(`sharedWithMe:${s ? "bind" : "clear"}`); },
    afterFeedFirst,
    retryMs: [1, 1],
    onLoadFailed: (error) => failures.push(error),
  };
  return { calls, failures, deps };
}

beforeEach(() => {
  resetLanesForTests();
  resetShareStoresForTests();
});
afterEach(() => {
  resetLanesForTests();
  resetShareStoresForTests();
});

test("a Feed landing binds the share stores only after the Feed's first load", async () => {
  noteScreen(true);
  const { calls, deps } = harness();
  bindShareStores(space, deps);
  await flush();
  expect(calls).toEqual([]);
  markFeedFresh();
  await flush();
  expect(calls).toEqual(["sharedWithMe:bind", "load", "native:bind"]);
});

test("a space replaced before the Feed reports is never bound; sign-out clears only what was bound", async () => {
  noteScreen(true);
  const { calls, deps } = harness();
  const cancel = bindShareStores(space, deps);
  cancel();
  bindShareStores(null, deps);
  markFeedFresh();
  await flush();
  expect(calls).toEqual(["sharedWithMe:clear"]);

  bindShareStores(space, deps);
  await flush();
  bindShareStores(null, deps);
  await flush();
  expect(calls).toEqual(["sharedWithMe:clear", "sharedWithMe:bind", "load", "native:bind", "sharedWithMe:clear", "load", "native:clear"]);
});

test("a failed load of the recording-share stores is retried, then reported instead of left idle", async () => {
  let failuresLeft = 1;
  const { calls, failures, deps } = harness((calls) => async () => {
    if (failuresLeft-- > 0) throw new Error("chunk failed");
    return loads(calls)();
  });
  bindShareStores(space, deps);
  await Bun.sleep(20);
  expect(calls).toEqual(["sharedWithMe:bind", "load", "load", "native:bind"]);
  expect(failures).toEqual([]);

  const broken = harness(() => async () => { throw new Error("chunk failed"); });
  bindShareStores(space, broken.deps);
  await Bun.sleep(20);
  expect(broken.calls).toEqual(["sharedWithMe:bind", "load", "load", "load"]);
  expect(broken.failures).toHaveLength(1);
});
