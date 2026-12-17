import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import type { MainWebSettings } from "./botsApi";
import { ConnectAppsSection } from "./ConnectAppsSection";
import type { MeetingsAccessApi } from "./MeetingsAccess";
import type { ReadSettings } from "./trustbotReadGrant";
import type { WebAccessApi } from "./WebAccess";

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function makeApis(initialAreas: ReadSettings["areas"], initialWeb: MainWebSettings) {
  let settings: ReadSettings = {
    serviceDid: "did:key:test",
    grantCid: "cid-1",
    areas: initialAreas,
    expiresAt: Date.now() + 86_400_000,
    telegramExpiresAt: null,
  };
  let web: MainWebSettings = initialWeb;
  const setCalls: Array<{ area: string; enabled: boolean }> = [];

  const meetings: MeetingsAccessApi = {
    readSettings: async () => settings,
    setReadArea: async (area, enabled) => {
      setCalls.push({ area, enabled });
      settings = { ...settings, areas: { ...settings.areas, [area]: enabled ? "on" : "off" } };
      return settings;
    },
    signReadGrant: async () => ({ serialized: "test", siwe: "test", signature: "0x" }),
    revokeReadGrant: async () => {},
  };

  const webAccess: WebAccessApi = {
    getMainWeb: async () => web,
    setMainWeb: async (next) => {
      web = { ...web, mode: next.mode, hosts: next.hosts };
      return web;
    },
  };

  return { meetings, webAccess, getSettings: () => settings, setCalls };
}

test("counts permissions separately from source sync and shows the scope of each grant", async () => {
  restore = installDom();
  const { meetings, webAccess, getSettings } = makeApis(
    { meetings: "on", feed_chats: "ended", telegram: "off" },
    { mode: "any", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } },
  );

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  let currentSettings: ReadSettings | null = await meetings.readSettings();
  const renderSection = async () => {
    await act(async () => root!.render(
      <ConnectAppsSection
        meetings={meetings}
        webAccess={webAccess}
        readSettings={currentSettings}
        revision={0}
        webRevision={0}
        onReadSettings={(s) => { currentSettings = s; }}
        onReadChanged={(s) => { currentSettings = s; }}
      />,
    ));
    await flush();
  };

  await renderSection();
  expect(host.querySelector("[data-connect-apps-count]")?.textContent).toBe("2 allowed");

  expect(host.textContent).toContain("Agent access");
  expect(host.textContent).toContain("doesn’t sync an account");
  expect(host.textContent).toContain("Upcoming calendar events aren’t available here");
  expect(host.textContent).toContain("TinyCloud Inbox");
  expect(host.textContent).toContain("separate OpenKey approval");
  expect(host.textContent).toContain("including new chats unless you exclude them");
  expect(host.textContent).not.toContain("Connected");
  const feedRow = host.querySelector('[data-connect-app-row="feed_chats"]')!;
  const authBtn = feedRow.querySelector<HTMLButtonElement>('[data-connect-action="authorize"]')!;
  expect(authBtn.textContent).toContain("Authorize");

  const tgRow = host.querySelector('[data-connect-app-row="telegram"]')!;
  expect(tgRow.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");

  await act(async () => authBtn.click());
  await flush();
  await renderSection();
  expect(getSettings().areas.feed_chats).toBe("on");
  expect(host.querySelector("[data-connect-apps-count]")?.textContent).toBe("3 allowed");
});

test("granting access with the Telegram row expanded shows the new picker and only one disclosure", async () => {
  restore = installDom();
  const { meetings, getSettings } = makeApis(
    { meetings: "off", feed_chats: "off", telegram: "off" },
    { mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } },
  );
  const consent = Promise.withResolvers<Awaited<ReturnType<MeetingsAccessApi["signReadGrant"]>>>();
  meetings.signReadGrant = () => consent.promise;
  meetings.telegramChatReadAccess = {
    listChats: async () => [{ id: "inbox:1", title: "Test group" }],
    readDeniedChatIds: async () => new Set(),
    setChatDenied: async () => new Set(),
  };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = () => act(async () => root!.render(
    <ConnectAppsSection meetings={meetings} readSettings={getSettings()} revision={0} webRevision={0}
      onReadSettings={() => {}} onReadChanged={() => {}} />,
  ));
  await render();
  const row = host.querySelector('[data-connect-app-row="telegram"]')!;
  await act(async () => row.querySelector<HTMLButtonElement>("button")!.click());
  expect(row.textContent?.match(/separate OpenKey approval/g)).toHaveLength(1);
  await act(async () => row.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  expect(row.textContent).not.toContain("Test group");
  await act(async () => consent.resolve({ serialized: "test", siwe: "test", signature: "0x" }));
  await render();
  expect(row.textContent).toContain("Test group");
  expect(row.textContent).toContain("Turn off");
});

test("an unavailable web service with an enabled policy is not counted as usable", async () => {
  restore = installDom();
  const { webAccess } = makeApis(
    { meetings: "off", feed_chats: "off" },
    { mode: "any", hosts: [], available: false, today: { searches: 0, pages: 0, blocked: 0 } },
  );
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <ConnectAppsSection webAccess={webAccess} readSettings={null} revision={0} webRevision={0}
      onReadSettings={() => {}} onReadChanged={() => {}} />,
  ));
  await flush();
  expect(host.querySelector("[data-connect-apps-count]")?.textContent).toBe("0 allowed");
  expect(host.querySelector('[data-connect-app-row="web"]')?.textContent).toContain("Unavailable");
  expect(host.querySelector('[data-connect-app-row="telegram"]')).toBeNull();
});
