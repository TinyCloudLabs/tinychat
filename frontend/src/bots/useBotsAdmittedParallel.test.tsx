import { afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import type { BotsApi } from "./botsApi";
import { useBotsAdmitted } from "./useBotsAdmitted";

let restoreDom: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restoreDom?.();
  restoreDom = undefined;
});

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => map.clear(),
  } as Storage;
}

const ACCOUNT = "did:pkh:eip155:1:0x2222222222222222222222222222222222222222";

function Probe({ api, onValue }: { api: BotsApi; onValue: (value: boolean | null) => void }) {
  onValue(useBotsAdmitted(api, ACCOUNT));
  return null;
}

test("an account seen admitted opens at once and reads the status and Main's messages side by side", async () => {
  restoreDom = installDom({ localStorage: memoryStorage() });
  localStorage.setItem(`tinychat:bots-admitted:v1:${ACCOUNT}`, "1");
  const status = Promise.withResolvers<{ enabled: boolean }>();
  const getBotsStatus = mock(() => status.promise);
  const listMainMessages = mock(async () => []);
  const api = { getBotsStatus, listMainMessages } as unknown as BotsApi;
  const values: (boolean | null)[] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe api={api} onValue={(value) => values.push(value)} />));
  expect(getBotsStatus).toHaveBeenCalledTimes(1);
  expect(listMainMessages).toHaveBeenCalledTimes(1);
  expect(values[0]).toBe(true);
  await act(async () => status.resolve({ enabled: true }));
  expect(values.at(-1)).toBe(true);
});

test("a first check reads Main's messages only after the status, then remembers the answer", async () => {
  restoreDom = installDom({ localStorage: memoryStorage() });
  localStorage.removeItem(`tinychat:bots-admitted:v1:${ACCOUNT}`);
  const status = Promise.withResolvers<{ enabled: boolean }>();
  const listMainMessages = mock(async () => []);
  const api = { getBotsStatus: () => status.promise, listMainMessages } as unknown as BotsApi;
  const values: (boolean | null)[] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe api={api} onValue={(value) => values.push(value)} />));
  expect(values.at(-1)).toBeNull();
  expect(listMainMessages).not.toHaveBeenCalled();
  await act(async () => status.resolve({ enabled: true }));
  expect(values.at(-1)).toBe(true);
  expect(localStorage.getItem(`tinychat:bots-admitted:v1:${ACCOUNT}`)).toBe("1");
});

test("an account the status turns away is shown out and forgotten", async () => {
  restoreDom = installDom({ localStorage: memoryStorage() });
  localStorage.setItem(`tinychat:bots-admitted:v1:${ACCOUNT}`, "1");
  const api = {
    getBotsStatus: async () => ({ enabled: false }),
    listMainMessages: async () => { throw new Error("bots_disabled"); },
  } as unknown as BotsApi;
  const values: (boolean | null)[] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Probe api={api} onValue={(value) => values.push(value)} />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(values.at(-1)).toBe(false);
  expect(localStorage.getItem(`tinychat:bots-admitted:v1:${ACCOUNT}`)).toBeNull();
});
