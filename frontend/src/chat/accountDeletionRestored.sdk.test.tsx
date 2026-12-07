// "Erase account" and "Delete OpenKey account" revoke the Fireflies import permissions at the node. After a page reload the
// session's wallet cannot sign, so the owner's OpenKey signs each revocation after the owner's own tap. Real components and
// web SDK; the node, the backend and OpenKey's connect are stubbed. Fixture: test-fixtures/restoredSession.fixture.ts.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

// bun's mock.module is process-wide, so the real module is put back when this file is done. Only the wallet connect is
// stubbed, so no OpenKey window opens.
const actualClient = await import("@tinyboilerplate/client");
afterAll(() => { mock.module("@tinyboilerplate/client", () => actualClient); });
type Connect = (options?: unknown) => Promise<unknown>;
let connectsTo: Connect | undefined;
mock.module("@tinyboilerplate/client", () => ({
  ...actualClient,
  connectWallet: (options?: unknown) => (connectsTo ? connectsTo(options) : Promise.reject(new Error("no OpenKey window in a test"))),
}));

import { IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE } from "@/lib/connectors/connectorLifecycle";
import {
  ADDRESS, CID_A, CID_B, backend, expectRevocationFor, nodeRevokes, openkey, restoredSession, signedInSession, useRestoredWorld, world,
} from "../../test-fixtures/restoredSession.fixture";

useRestoredWorld();

const BASE = "https://api.example";
const GRANT = `${BASE}/api/connectors/fireflies/delegation`;
const CREDS = `${BASE}/api/connectors/credentials/fireflies`;
const store = { getToken: () => "token", isExpired: () => false, getAddress: () => ADDRESS } as unknown as SessionStore;

beforeEach(() => {
  connectsTo = undefined;
  backend.answer = (url, init) => {
    const key = `${init?.method ?? "GET"} ${url.origin}${url.pathname}`;
    const json = (body: unknown) => Response.json(body);
    switch (key) {
      case `DELETE ${BASE}/api/transcriber/meetings`: return json({ removed: 0, deleting: 0, listOnly: 0, notDeleted: 0, privateCloudDeleted: null });
      case `DELETE ${BASE}/api/connectors/webhooks/deleted`: return new Response(null, { status: 204 });
      case `GET ${GRANT}/grants`: return json({ grantCids: [CID_A, CID_B] });
      case `DELETE ${GRANT}`: return json({ state: "none", expiresAt: null });
      case `GET ${CREDS}`: return json({ connected: true });
      case `DELETE ${CREDS}`: return json({ deleted: true, upstreamRevoked: true });
      default: return new Response(null, { status: 500 });
    }
  };
});

function ownerOpenKey() {
  const key = openkey();
  connectsTo = key.connect;
  return key.seen;
}

async function mount(render: () => Promise<React.ReactElement>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(await render()); });
  return {
    host,
    text: () => host.textContent ?? "",
    alert: () => host.querySelector("[role=alert]")?.textContent ?? null,
    tick: async (check: () => boolean) => { for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); },
    click: async (label: string) => {
      const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    },
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

describe("Delete OpenKey account", () => {
  const mountDelete = (tcw: TinyCloudWeb) => {
    let opens = 0;
    return mount(async () => {
      const { DeleteOpenKeyAccountButton } = await import("./DeleteOpenKeyAccountButton");
      return <DeleteOpenKeyAccountButton backendUrl={BASE} sessionStore={store} tcw={tcw} openDeletionPage={async () => { opens += 1; }} />;
    }).then(page => ({ ...page, opened: () => opens }));
  };

  test("a restored session: the tap on the row starts it, then OpenKey approves each permission's revocation, then OpenKey's page opens", async () => {
    const tcw = await restoredSession();
    const seen = ownerOpenKey();
    const page = await mountDelete(tcw);
    expect(seen.connects).toBe(0);
    await page.click("Delete OpenKey account");
    await page.tick(() => page.opened() > 0);
    expect([...world.revoked].sort()).toEqual([CID_A, CID_B].sort());
    expect(seen.approvals).toHaveLength(2);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expectRevocationFor(seen.approvals[1]!, CID_B);
    expect(page.alert()).toBeNull();
    expect(page.opened()).toBe(1);
    await page.unmount();
  });

  test("a restored session whose OpenKey approval cannot be had discloses the unconfirmed permissions and deletes nothing more", async () => {
    const tcw = await restoredSession();
    const page = await mountDelete(tcw);
    await page.click("Delete OpenKey account");
    await page.tick(() => page.alert() !== null);
    expect(page.alert()).toContain(IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE);
    expect(nodeRevokes()).toBe(0);
    expect(page.opened()).toBe(0);
    await page.unmount();
  });

  test("a session whose wallet signs revokes both permissions directly, and asks OpenKey for nothing", async () => {
    const tcw = await signedInSession();
    const seen = ownerOpenKey();
    const page = await mountDelete(tcw);
    await page.click("Delete OpenKey account");
    await page.tick(() => page.opened() > 0);
    expect([...world.revoked].sort()).toEqual([CID_A, CID_B].sort());
    expect(seen.connects).toBe(0);
    expect(page.opened()).toBe(1);
    await page.unmount();
  });
});

describe("Erase account", () => {
  const mountErase = (tcw: TinyCloudWeb) => mount(async () => {
    const { EraseAccountButton } = await import("./EraseAccountButton");
    const erase = { erase: async () => ({ status: "complete" as const, steps: [] }) };
    return <EraseAccountButton backendUrl={BASE} sessionStore={store} tcw={tcw} erase={erase as never} openDeletionPage={async () => {}} />;
  });
  const confirm = async (page: Awaited<ReturnType<typeof mountErase>>) => {
    await page.click("Delete OpenKey account");
    await act(async () => { (document.querySelector("input[type=checkbox]") as HTMLInputElement).click(); });
  };

  test("a restored session: nothing is signed until the owner confirms, then OpenKey approves each permission's revocation", async () => {
    const tcw = await restoredSession();
    const seen = ownerOpenKey();
    const page = await mountErase(tcw);
    await confirm(page);
    expect(seen.connects).toBe(0);
    expect(seen.approvals).toEqual([]);
    expect(nodeRevokes()).toBe(0);
    await page.click("Erase and continue to OpenKey");
    await page.tick(() => page.text().includes("Your TinyCloud One data is erased"));
    expect([...world.revoked].sort()).toEqual([CID_A, CID_B].sort());
    expect(seen.approvals).toHaveLength(2);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expectRevocationFor(seen.approvals[1]!, CID_B);
    expect(page.text()).not.toContain(IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE);
    await page.unmount();
  });

  test("a restored session whose OpenKey approval cannot be had discloses the unconfirmed permissions, and the erase goes on as it did", async () => {
    const tcw = await restoredSession();
    const page = await mountErase(tcw);
    await confirm(page);
    await page.click("Erase and continue to OpenKey");
    await page.tick(() => page.text().includes("Your TinyCloud One data is erased"));
    expect(nodeRevokes()).toBe(0);
    expect(page.text()).toContain(IMPORT_GRANT_REVOKE_UNCONFIRMED_MESSAGE);
    await page.unmount();
  });

  test("a session whose wallet signs revokes both permissions directly, and asks OpenKey for nothing", async () => {
    const tcw = await signedInSession();
    const seen = ownerOpenKey();
    const page = await mountErase(tcw);
    await confirm(page);
    await page.click("Erase and continue to OpenKey");
    await page.tick(() => page.text().includes("Your TinyCloud One data is erased"));
    expect([...world.revoked].sort()).toEqual([CID_A, CID_B].sort());
    expect(seen.connects).toBe(0);
    await page.unmount();
  });
});
