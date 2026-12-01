import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionStore } from "@tinyboilerplate/client";

import { installDom } from "@/test/dom";
import { READ_REVOKE_PENDING } from "./botsStrings";
import { MeetingsAccess, type MeetingsAccessApi } from "./MeetingsAccess";
import { pendingReadRevokes } from "./readRevokePending";
import type { ReadSettings } from "./trustbotReadGrant";

let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
});

const DID = "did:pkh:eip155:1:0x" + "11".repeat(20);
const ADDRESS = "0x" + "22".repeat(20);
const GRANT = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const UNTIL = Date.now() + 5 * 86_400_000;
const on = { serviceDid: DID, expiresAt: UNTIL, grantCid: GRANT, areas: { meetings: "on" } } as ReadSettings;
const off = { serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off" } } as ReadSettings;
const date = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

async function turnOff(revoke: "ok" | "fail") {
  restore = installDom({});
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, ADDRESS);
  const api: MeetingsAccessApi = {
    readSettings: async () => on,
    signReadGrant: async () => { throw new Error("unused"); },
    setReadArea: async () => off,
    revokeReadGrant: async () => { if (revoke === "fail") throw new Error("read_revoke_failed"); },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(<MeetingsAccess api={api} />));
  await flush();
  const turnOffButton = [...host.querySelectorAll("button")].find(node => node.textContent === "Turn off")!;
  await act(async () => { turnOffButton.click(); });
  await flush();
  return host;
}

test("Off with an unfinished revoke tells the owner when the grant ends by itself and that it is kept", async () => {
  const host = await turnOff("fail");
  const note = host.querySelector('[role="status"]');
  expect(note?.textContent).toBe(READ_REVOKE_PENDING(date(UNTIL), true));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(pendingReadRevokes(ADDRESS).map(entry => entry.cid)).toEqual([GRANT]);
});

test("Off with a confirmed revoke shows no revoke note", async () => {
  const host = await turnOff("ok");
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);
});
