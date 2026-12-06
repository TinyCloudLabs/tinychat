import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import { privateKeyToAccount } from "viem/accounts";
import { registryOwnerKeyV2, registryOwnerSubjectV1 } from "@tinycloud/sdk-core";
import { installDom } from "@/test/dom";
import type { RegistryClearOutcome } from "@/lib/registryConsent/clear";

// TC-4488: the public registry record is emptied first, in the owner's own session, ahead of the Fireflies revoke and the
// server erase. A failure that another try can fix offers "Try again" and "Erase anyway" and erases nothing meanwhile; one
// that cannot be fixed lets the erase go on and the done state says the record stays. Real component and clients, stubbed
// network and SDK; no production registry.

const SENTINEL = "sentinel-session-token-4488";
const ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const DID = `did:pkh:eip155:1:${ACCOUNT.address}`;
const BASE = "https://api.example";
const ERASE = `POST ${BASE}/api/account/erase`;
const GRANTS = `GET ${BASE}/api/connectors/fireflies/delegation/grants`;
const REGISTRY = "https://registry.tinycloud.xyz";
const V2 = `GET ${REGISTRY}/v2/locations/${encodeURIComponent(registryOwnerKeyV2(DID))}`;
const V1 = `GET ${REGISTRY}/v1/locations/${encodeURIComponent(registryOwnerSubjectV1(ACCOUNT.address))}`;
const V1_RECORD = {
  record: {
    version: 1,
    subject: registryOwnerSubjectV1(ACCOUNT.address),
    multiaddrs: ["/dns4/node.tinycloud.xyz/tcp/443/https"],
    updated_at: "2026-04-28T16:00:00.000Z",
    sequence: 1,
    signature: "0x01",
  },
};

let cleanDom: (() => void) | undefined;
const realFetch = globalThis.fetch;
const spies: Array<{ mockRestore: () => void }> = [];
let calls: string[];
let answers: Record<string, Array<{ status: number; body?: unknown }>>;

const rows = new Map<string, string>();
const memoryStorage = {
  getItem: (key: string) => rows.get(key) ?? null,
  setItem: (key: string, value: string) => void rows.set(key, value),
  removeItem: (key: string) => void rows.delete(key),
  clear: () => rows.clear(),
} as unknown as Storage;

beforeAll(() => { cleanDom = installDom({ localStorage: memoryStorage }); });
afterAll(() => { cleanDom?.(); });
beforeEach(() => {
  calls = [];
  answers = { [V2]: [{ status: 404, body: {} }], [V1]: [{ status: 404, body: {} }], [GRANTS]: [{ status: 404 }] };
  localStorage.clear();
  for (const level of ["log", "info", "warn", "error"] as const) spies.push(spyOn(console, level).mockImplementation(() => {}));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push(key);
    const queue = answers[key];
    const next = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (!next) throw new Error(`no answer for ${key}`);
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  localStorage.clear();
  while (spies.length > 0) spies.pop()!.mockRestore();
});

/** `outcomes` are the SDK's answers to successive clears. */
async function mount(outcomes: RegistryClearOutcome[]) {
  const { EraseAccountButton } = await import("./EraseAccountButton");
  const sessionStore = { getToken: () => SENTINEL, isExpired: () => false, getAddress: () => ACCOUNT.address } as unknown as SessionStore;
  let clears = 0;
  const tcw = {
    did: DID,
    revokeDelegation: async () => ({ ok: true }),
    clearOwnerRegistryRecord: async (): Promise<RegistryClearOutcome> => {
      calls.push("clear");
      const outcome = outcomes[Math.min(clears, outcomes.length - 1)]!;
      clears += 1;
      return outcome;
    },
  };
  let opens = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<EraseAccountButton backendUrl={BASE} sessionStore={sessionStore} tcw={tcw as never} openDeletionPage={async () => { opens += 1; }} />);
  });
  const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
  return {
    clears: () => clears,
    buttons,
    opened: () => opens,
    text: () => host.textContent ?? "",
    alert: () => host.querySelector("[role=alert]")?.textContent ?? null,
    status: () => host.querySelector("[role=status]")?.textContent ?? null,
    click: async (label: string) => {
      const button = [...host.querySelectorAll("button")].find((b) => b.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    },
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

async function confirmed(page: Awaited<ReturnType<typeof mount>>) {
  await page.click("Delete OpenKey account");
  await act(async () => { (document.querySelector("input[type=checkbox]") as HTMLInputElement).click(); });
  await page.click("Erase and continue to OpenKey");
}

const COMPLETE = { status: 200, body: { status: "complete", steps: [] } };
const ERASED = "Your TinyCloud One data is erased.";
const RECORD_STAYS = "Your TinyCloud One data is erased, but your public record couldn’t be emptied.";
const FAILED = "We couldn’t empty your public record. It names the server that holds your account. If you erase anyway, the record stays, and it can’t be emptied after your account is gone.";

test("the record is emptied and read back first, ahead of the Fireflies step and the erase, and the done text is unchanged", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["cleared"]);
  await confirmed(page);
  expect(calls).toEqual(["clear", V2, V1, GRANTS, ERASE]);
  expect(page.status()).toBe(ERASED);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("a clear that fails stops everything: nothing is erased, and the owner can try again or erase anyway", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["unavailable", "cleared"]);
  await confirmed(page);
  expect(calls).toEqual(["clear"]);
  expect(page.alert()).toBe(FAILED);
  expect(page.buttons()).toEqual(["Try again", "Erase anyway", "Cancel"]);
  expect(page.opened()).toBe(0);
  await page.click("Try again");
  expect(page.clears()).toBe(2);
  expect(calls).toEqual(["clear", "clear", V2, V1, GRANTS, ERASE]);
  expect(page.status()).toBe(ERASED);
  await page.unmount();
});

test("Erase anyway erases without another clear, says the record stays, and OpenKey is still the owner's tap", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["unavailable"]);
  await confirmed(page);
  await page.click("Erase anyway");
  expect(calls).toEqual(["clear", GRANTS, ERASE]);
  expect(page.status()).toBe(RECORD_STAYS);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  expect(page.opened()).toBe(0);
  await page.click("Continue to OpenKey");
  expect(page.opened()).toBe(1);
  await page.unmount();
});

test("Cancel on the failed screen sends nothing, and a later confirm tries the clear again", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["unavailable", "cleared"]);
  await confirmed(page);
  await page.click("Cancel");
  expect(page.buttons()).toEqual(["Delete OpenKey account"]);
  expect(calls).toEqual(["clear"]);
  await confirmed(page);
  expect(page.clears()).toBe(2);
  expect(page.status()).toBe(ERASED);
  await page.unmount();
});

test("an origin that cannot sign (the phone app) erases without asking, and says the record stays", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["needs-one"]);
  await confirmed(page);
  expect(calls).toEqual(["clear", GRANTS, ERASE]);
  expect(page.alert()).toBeNull();
  expect(page.status()).toBe(RECORD_STAYS);
  await page.unmount();
});

test("a legacy v1 record the SDK does not touch counts as not emptied, and the erase goes on", async () => {
  answers[V1] = [{ status: 200, body: V1_RECORD }];
  answers[ERASE] = [COMPLETE];
  const page = await mount(["absent"]);
  await confirmed(page);
  expect(calls).toEqual(["clear", V2, V1, GRANTS, ERASE]);
  expect(page.status()).toBe(RECORD_STAYS);
  await page.unmount();
});

test("a registry that cannot be read back is a failure the owner can retry, not a pass", async () => {
  answers[V2] = [{ status: 503 }, { status: 404, body: {} }];
  answers[ERASE] = [COMPLETE];
  const page = await mount(["absent"]);
  await confirmed(page);
  expect(calls).toEqual(["clear", V2, V1]);
  expect(page.buttons()).toEqual(["Try again", "Erase anyway", "Cancel"]);
  await page.click("Try again");
  expect(page.status()).toBe(ERASED);
  await page.unmount();
});

test("a retry of an erase that was pending does not clear the record a second time", async () => {
  answers[ERASE] = [{ status: 202, body: { status: "pending", steps: [] } }, COMPLETE];
  const page = await mount(["cleared"]);
  await confirmed(page);
  expect(page.buttons()).toEqual(["Try again"]);
  expect(page.alert()).toContain("in progress");
  await page.click("Try again");
  expect(page.clears()).toBe(1);
  expect(calls.filter((call) => call === "clear")).toHaveLength(1);
  expect(page.status()).toBe(ERASED);
  await page.unmount();
});
