import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import { installDom } from "@/test/dom";
import { IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE } from "@/lib/connectors/connectorLifecycle";

// Account deletion asks for a confirmation, revokes the Fireflies import permissions at the node, has the server erase
// everything it holds, and opens OpenKey only when the server says the erase is complete. Real component and clients,
// stubbed network and node.

const SENTINEL = "sentinel-session-token-9e41";
const OWNER = "0xabc0000000000000000000000000000000000001";
const BASE = "https://api.example";
const ERASE = `${BASE}/api/account/erase`;
const GRANT = `${BASE}/api/connectors/fireflies/delegation`;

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
  answers = {};
  localStorage.clear();
  for (const level of ["log", "info", "warn", "error"] as const) spies.push(spyOn(console, level).mockImplementation(() => {}));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push(key);
    const queue = answers[key];
    const next = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (!next) throw new Error(`no answer for ${key} Bearer ${SENTINEL}`);
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  localStorage.clear();
  while (spies.length > 0) spies.pop()!.mockRestore();
});

async function mount(options: { withNode?: boolean; revokeResults?: Record<string, boolean> } = {}) {
  const { EraseAccountButton } = await import("./EraseAccountButton");
  const sessionStore = { getToken: () => SENTINEL, isExpired: () => false, getAddress: () => OWNER } as unknown as SessionStore;
  const revoked: string[] = [];
  const tcw = {
    revokeDelegation: async (cid: string) => {
      revoked.push(cid);
      calls.push(`revoke ${cid}`);
      return { ok: options.revokeResults?.[cid] ?? true };
    },
  };
  let opens = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <EraseAccountButton
        backendUrl={BASE}
        sessionStore={sessionStore}
        {...(options.withNode ? { tcw: tcw as never } : {})}
        openDeletionPage={async () => { opens += 1; }}
      />,
    );
  });
  const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
  return {
    host,
    revoked,
    buttons,
    opened: () => opens,
    text: () => host.textContent ?? "",
    alert: () => host.querySelector("[role=alert]")?.textContent ?? null,
    click: async (label: string) => {
      const button = [...host.querySelectorAll("button")].find((b) => b.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    },
    acknowledge: async () => {
      const box = host.querySelector("input[type=checkbox]") as HTMLInputElement;
      await act(async () => { box.click(); });
    },
    confirmDisabled: () => ([...host.querySelectorAll("button")].find((b) => b.textContent === "Erase and continue to OpenKey") as HTMLButtonElement).disabled,
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

async function confirmed(page: Awaited<ReturnType<typeof mount>>) {
  await page.click("Delete OpenKey account");
  await page.acknowledge();
  await page.click("Erase and continue to OpenKey");
}

test("nothing is sent until the owner reads the line and ticks the box, and Cancel sends nothing", async () => {
  const page = await mount();
  expect(page.buttons()).toEqual(["Delete OpenKey account"]);
  await page.click("Delete OpenKey account");
  expect(page.text()).toContain("This erases your TinyCloud One data now. Then OpenKey opens so you can delete your OpenKey account.");
  expect(page.confirmDisabled()).toBe(true);
  await page.click("Erase and continue to OpenKey");
  expect(calls).toEqual([]);
  await page.acknowledge();
  expect(page.confirmDisabled()).toBe(false);
  await page.click("Cancel");
  expect(page.buttons()).toEqual(["Delete OpenKey account"]);
  expect(calls).toEqual([]);
  expect(page.opened()).toBe(0);
  await page.unmount();
});

test("a complete erase says so and waits for the owner's tap to open OpenKey, which stays offered", async () => {
  localStorage.setItem("one.voiceprint.generation", "connected");
  answers = { [`POST ${ERASE}`]: [{ status: 200, body: { status: "complete", steps: [] } }] };
  const page = await mount();
  await confirmed(page);
  expect(calls).toEqual([`POST ${ERASE}`]);
  expect(page.text()).toContain("Your TinyCloud One data is erased.");
  expect(localStorage.getItem("one.voiceprint.generation")).not.toBe("connected");
  expect(page.alert()).toBeNull();
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  expect(page.opened()).toBe(0);
  await page.click("Continue to OpenKey");
  expect(page.opened()).toBe(1);
  expect(page.text()).toContain("Your TinyCloud One data is erased.");
  await page.click("Continue to OpenKey");
  expect(page.opened()).toBe(2);
  expect(calls).toEqual([`POST ${ERASE}`]);
  await page.unmount();
});

test("the line under the row shows only while the row is idle", async () => {
  const note = "Permanently deletes your OpenKey account and destroys its keys.";
  answers = { [`POST ${ERASE}`]: [{ status: 503, body: {} }] };
  const page = await mount();
  expect(page.text()).toContain(note);
  await page.click("Delete OpenKey account");
  expect(page.text()).not.toContain(note);
  await page.acknowledge();
  await page.click("Erase and continue to OpenKey");
  expect(page.alert()).toContain("We couldn’t finish erasing");
  expect(page.text()).not.toContain(note);
  await page.unmount();
});

test("an erase that is not complete offers a retry and no way to OpenKey, then offers OpenKey once it is complete", async () => {
  answers = { [`POST ${ERASE}`]: [{ status: 202, body: { status: "pending", steps: [] } }, { status: 200, body: { status: "complete", steps: [] } }] };
  const page = await mount();
  await confirmed(page);
  expect(page.alert()).toBe("Erasing your TinyCloud One data is in progress. Try again in a moment to check that it finished.");
  expect(page.buttons()).toEqual(["Try again"]);
  expect(page.opened()).toBe(0);
  await page.click("Try again");
  expect(calls).toEqual([`POST ${ERASE}`, `POST ${ERASE}`]);
  expect(page.opened()).toBe(0);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.click("Continue to OpenKey");
  expect(page.opened()).toBe(1);
  await page.unmount();
});

test("a failed erase shows the failure and a retry only", async () => {
  answers = { [`POST ${ERASE}`]: [{ status: 503, body: { error: "erase_unavailable" } }] };
  const page = await mount();
  await confirmed(page);
  expect(page.alert()).toBe("We couldn’t finish erasing your TinyCloud One data. Try again in a moment.");
  expect(page.buttons()).toEqual(["Try again"]);
  expect(page.opened()).toBe(0);
  await page.unmount();
});

test("the import permissions are listed and revoked at the node ahead of the erase, and not a second time on a retry", async () => {
  answers = {
    [`GET ${GRANT}/grants`]: [{ status: 200, body: { grantCids: ["cid-secrets", "cid-meetings"] } }],
    [`POST ${ERASE}`]: [{ status: 503 }, { status: 200, body: { status: "complete", steps: [] } }],
  };
  const page = await mount({ withNode: true });
  await confirmed(page);
  expect(calls).toEqual([`GET ${GRANT}/grants`, "revoke cid-secrets", "revoke cid-meetings", `POST ${ERASE}`]);
  expect(page.opened()).toBe(0);
  await page.click("Try again");
  expect(calls.slice(4)).toEqual([`POST ${ERASE}`]);
  expect(page.revoked).toEqual(["cid-secrets", "cid-meetings"]);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("the server's own permission copy is never removed by a separate request: only the erase takes it", async () => {
  answers = {
    [`GET ${GRANT}/grants`]: [{ status: 200, body: { grantCids: ["cid-a"] } }],
    [`POST ${ERASE}`]: [{ status: 200, body: { status: "complete", steps: [] } }],
  };
  const page = await mount({ withNode: true });
  await confirmed(page);
  expect(calls.filter((call) => call.startsWith("DELETE "))).toEqual([]);
  await page.unmount();
});

test("a list of permissions that cannot be read stops before the erase, with a retry and no way to OpenKey", async () => {
  answers = { [`GET ${GRANT}/grants`]: [{ status: 503 }] };
  const page = await mount({ withNode: true });
  await confirmed(page);
  expect(calls).toEqual([`GET ${GRANT}/grants`]);
  expect(page.alert()).toContain("Nothing was erased.");
  expect(page.buttons()).toEqual(["Try again"]);
  expect(page.opened()).toBe(0);
  await page.unmount();
});

test("a server with the import off holds no permission to list, and the erase goes ahead", async () => {
  answers = { [`GET ${GRANT}/grants`]: [{ status: 404 }], [`POST ${ERASE}`]: [{ status: 200, body: { status: "complete", steps: [] } }] };
  const page = await mount({ withNode: true });
  await confirmed(page);
  expect(calls).toEqual([`GET ${GRANT}/grants`, `POST ${ERASE}`]);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("a permission that could not be confirmed withdrawn is disclosed after the erase, and OpenKey waits for the owner", async () => {
  answers = {
    [`GET ${GRANT}/grants`]: [{ status: 200, body: { grantCids: ["cid-secrets", "cid-meetings"] } }],
    [`POST ${ERASE}`]: [{ status: 200, body: { status: "complete", steps: [] } }],
  };
  const page = await mount({ withNode: true, revokeResults: { "cid-meetings": false } });
  await confirmed(page);
  expect(page.text()).toContain("Your TinyCloud One data is erased.");
  expect(page.text()).toContain(IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  expect(page.opened()).toBe(0);
  await page.click("Continue to OpenKey");
  expect(page.opened()).toBe(1);
  await page.unmount();
});

test("a permission this browser owes a revoke is revoked even when the server holds none", async () => {
  localStorage.setItem(`tinychat:fireflies-import-pending-revokes:${OWNER}`, JSON.stringify([{ cid: "cid-owed", at: Date.now() }]));
  answers = {
    [`GET ${GRANT}/grants`]: [{ status: 200, body: { grantCids: [] } }],
    [`POST ${ERASE}`]: [{ status: 200, body: { status: "complete", steps: [] } }],
  };
  const page = await mount({ withNode: true });
  await confirmed(page);
  expect(page.revoked).toEqual(["cid-owed"]);
  expect(localStorage.getItem(`tinychat:fireflies-import-pending-revokes:${OWNER}`)).toBeNull();
  expect(page.opened()).toBe(0);
  expect(page.buttons()).toEqual(["Continue to OpenKey"]);
  await page.unmount();
});

test("the session token appears in no rendered text or log, even when the network fails", async () => {
  const logged: string[] = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    spies.push(spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); }));
  }
  globalThis.fetch = (async () => { throw new Error(`connect failed Bearer ${SENTINEL}`); }) as typeof fetch;
  const page = await mount();
  await confirmed(page);
  expect(page.alert()).toBe("We couldn’t finish erasing your TinyCloud One data. Try again in a moment.");
  expect(page.host.innerHTML).not.toContain(SENTINEL);
  expect(logged.join("\n")).not.toContain(SENTINEL);
  expect(page.opened()).toBe(0);
  await page.unmount();
});
