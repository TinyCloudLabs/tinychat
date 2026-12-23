import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import { privateKeyToAccount } from "viem/accounts";
import { registryOwnerKeyV2, registryOwnerSubjectV1 } from "@tinycloud/sdk-core";
import { installDom } from "@/test/dom";
import { reportRegistryPublishError } from "@/lib/registryConsent/adapter";
import type { RegistryClearOutcome } from "@/lib/registryConsent/clear";

// TC-4488: once the server reports the erase complete, the owner's public registry record is emptied from the owner's tap (a
// "Finish" step with Try again and Skip), ahead of OpenKey's deletion page. A failed or abandoned erase never touches the record.
// Real component and clients, stubbed network and SDK; no production registry.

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

/** Set by a test to keep the SDK's clear pending until it resolves. */
let holdClear: Promise<void> | undefined;
/** Set by a test: the owner closes OpenKey's approval on the next clear. */
let closeApproval = false;

/** `outcomes` are the SDK's answers to successive clears; `null` is an SDK without the method. */
async function mount(outcomes: RegistryClearOutcome[] | null) {
  const { EraseAccountButton } = await import("./EraseAccountButton");
  const sessionStore = { getToken: () => SENTINEL, isExpired: () => false, getAddress: () => ACCOUNT.address } as unknown as SessionStore;
  let clears = 0;
  const tcw = {
    did: DID,
    revokeDelegation: async () => ({ ok: true }),
    ...(outcomes && {
      clearOwnerRegistryRecord: async (): Promise<RegistryClearOutcome> => {
        calls.push("clear");
        await holdClear;
        if (closeApproval) {
          closeApproval = false;
          // The SDK gives the signer's error to its error hook and answers "unavailable".
          reportRegistryPublishError(Object.assign(new Error("closed"), { code: "USER_CANCELLED" }));
          return "unavailable";
        }
        const outcome = outcomes[Math.min(clears, outcomes.length - 1)]!;
        clears += 1;
        return outcome;
      },
    }),
  };
  let opens = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<EraseAccountButton backendUrl={BASE} sessionStore={sessionStore} tcw={tcw as never} openDeletionPage={async () => { opens += 1; }} />);
  });
  return {
    clears: () => clears,
    buttons: () => [...host.querySelectorAll("button")].map((b) => b.textContent),
    opened: () => opens,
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

interface Page {
  clears(): number;
  buttons(): Array<string | null>;
  opened(): number;
  alert(): string | null;
  status(): string | null;
  click(label: string): Promise<void>;
  unmount(): Promise<void>;
}

async function confirmed(page: Page) {
  await page.click("Delete OpenKey account");
  await act(async () => { (document.querySelector("input[type=checkbox]") as HTMLInputElement).click(); });
  await page.click("Erase and continue to OpenKey");
}

const COMPLETE = { status: 200, body: { status: "complete", steps: [] } };
const ERASED = "Your TinyCloud One data is erased.";
const RECORD_STAYS = "Your TinyCloud One data is erased, but your public record couldn’t be emptied.";
const STEP = "Your TinyCloud One data is erased. Your public record names the server that held your account. Empty it before you continue to OpenKey: once your OpenKey account is deleted, it can’t be emptied.";
const FINISH = "Empty public record";

test("the record is untouched until the erase is complete, then one tap empties it and the registry is read back", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["cleared"]);
  await confirmed(page);
  expect(calls).toEqual([GRANTS, ERASE]);
  expect(page.status()).toBe(STEP);
  expect(page.buttons()).toEqual([FINISH, "Skip"]);
  expect(page.opened()).toBe(0);
  await page.click(FINISH);
  expect(calls).toEqual([GRANTS, ERASE, "clear", V2, V1]);
  expect(page.status()).toBe(ERASED);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.click("Continue to OpenKey");
  expect(page.opened()).toBe(1);
  await page.unmount();
});

test("an erase that fails or is pending never reaches the record, and the step comes only once the erase completes", async () => {
  answers[ERASE] = [{ status: 503, body: {} }, { status: 202, body: { status: "pending", steps: [] } }, COMPLETE];
  const page = await mount(["cleared"]);
  await confirmed(page);
  expect(page.buttons()).toEqual(["Try again"]);
  await page.click("Try again");
  expect(page.alert()).toContain("in progress");
  expect(page.buttons()).toEqual(["Try again"]);
  expect(page.clears()).toBe(0);
  await page.click("Try again");
  expect(page.buttons()).toEqual([FINISH, "Skip"]);
  expect(page.clears()).toBe(0);
  await page.unmount();
});

test("a clear that fails with a retry to offer says the record is not emptied, and Try again empties it", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["unavailable", "cleared"]);
  await confirmed(page);
  await page.click(FINISH);
  expect(page.alert()).toBe(RECORD_STAYS);
  expect(page.buttons()).toEqual(["Try again", "Skip"]);
  expect(page.opened()).toBe(0);
  await page.click("Try again");
  expect(page.clears()).toBe(2);
  expect(page.status()).toBe(ERASED);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("closing OpenKey's approval offers the step again as it was, with no error, and the next tap empties the record", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["cleared"]);
  await confirmed(page);
  closeApproval = true;
  await page.click(FINISH);
  expect(page.alert()).toBeNull();
  expect(page.status()).toBe(STEP);
  expect(page.buttons()).toEqual([FINISH, "Skip"]);
  await page.click(FINISH);
  expect(page.status()).toBe(ERASED);
  await page.unmount();
});

test("Skip leaves the record alone and ends in the sentence that says it was not emptied", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["cleared"]);
  await confirmed(page);
  await page.click("Skip");
  expect(page.clears()).toBe(0);
  expect(page.status()).toBe(RECORD_STAYS);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  expect(page.opened()).toBe(0);
  await page.unmount();
});

test("Skip after a failed try ends the same way", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["unavailable"]);
  await confirmed(page);
  await page.click(FINISH);
  await page.click("Skip");
  expect(page.status()).toBe(RECORD_STAYS);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("an origin that cannot sign (the phone app) ends in the not emptied sentence with no retry", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(["needs-one"]);
  await confirmed(page);
  await page.click(FINISH);
  expect(page.alert()).toBeNull();
  expect(page.status()).toBe(RECORD_STAYS);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("a legacy v1 record the SDK does not touch ends in the not emptied sentence with no retry", async () => {
  answers[V1] = [{ status: 200, body: V1_RECORD }];
  answers[ERASE] = [COMPLETE];
  const page = await mount(["absent"]);
  await confirmed(page);
  await page.click(FINISH);
  expect(calls.slice(-3)).toEqual(["clear", V2, V1]);
  expect(page.status()).toBe(RECORD_STAYS);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("a registry that cannot be read back is a failure with a retry, not a pass", async () => {
  answers[V2] = [{ status: 503 }, { status: 404, body: {} }];
  answers[ERASE] = [COMPLETE];
  const page = await mount(["absent"]);
  await confirmed(page);
  await page.click(FINISH);
  expect(page.buttons()).toEqual(["Try again", "Skip"]);
  await page.click("Try again");
  expect(page.status()).toBe(ERASED);
  await page.unmount();
});

test("an SDK without the clear has no step: the erase ends in the plain done text", async () => {
  answers[ERASE] = [COMPLETE];
  const page = await mount(null);
  await confirmed(page);
  expect(calls).toEqual([GRANTS, ERASE]);
  expect(page.status()).toBe(ERASED);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("while the clear runs the card says the record is being emptied, and nothing else is offered", async () => {
  answers[ERASE] = [COMPLETE];
  const { promise, resolve: release } = Promise.withResolvers<void>();
  holdClear = promise;
  const page = await mount(["cleared"]);
  await confirmed(page);
  await page.click(FINISH);
  expect(page.status()).toBe("Emptying your public record…");
  expect(page.buttons()).toEqual([]);
  await act(async () => { release(); });
  expect(page.status()).toBe(ERASED);
  holdClear = undefined;
  await page.unmount();
});
