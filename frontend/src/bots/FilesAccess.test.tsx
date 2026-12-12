import { afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import type { MainWebSettings } from "./botsApi";
import { ACCESS_OFFER_STRINGS, FILES_ACCESS_STRINGS } from "./botsStrings";
import { ConnectAppsSection } from "./ConnectAppsSection";
import { InlineAccessOffer } from "./InlineAccessOffer";
import { FilesAccess, type MeetingsAccessApi } from "./MeetingsAccess";
import { ensureDefaultTrustBotReads, type ReadGrant, type ReadSettings } from "./trustbotReadGrant";
import type { WebAccessApi } from "./WebAccess";
import { parseAccessOffer } from "./webHost";

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function makeApis(initialAreas: ReadSettings["areas"]) {
  let settings: ReadSettings = {
    serviceDid: "did:pkh:eip155:1:0x1111111111111111111111111111111111111111",
    grantCid: "cid-1",
    areas: initialAreas,
    expiresAt: Date.now() + 86_400_000,
    telegramExpiresAt: null,
  };
  const setCalls: Array<{ area: string; enabled: boolean }> = [];
  const signedAreas: string[][] = [];

  const meetings: MeetingsAccessApi = {
    readSettings: async () => settings,
    setReadArea: async (area, enabled) => {
      setCalls.push({ area, enabled });
      settings = { ...settings, areas: { ...settings.areas, [area]: enabled ? "on" : "off" } };
      return settings;
    },
    signReadGrant: async (_did, areas) => {
      signedAreas.push([...areas]);
      return { serialized: JSON.stringify({ cid: "cid-next" }), siwe: "siwe", signature: "0x" };
    },
    revokeReadGrant: async () => {},
  };

  const webAccess: WebAccessApi = {
    getMainWeb: async () => ({ mode: "off", hosts: [] } satisfies MainWebSettings),
    setMainWeb: async (next) => next,
  };

  return { meetings, webAccess, setCalls, signedAreas };
}

test("FilesAccess shows Uploaded files copy and turns files on with active areas", async () => {
  restore = installDom();
  const { meetings, setCalls, signedAreas } = makeApis({ meetings: "on", feed_chats: "off", files: "off" });
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => { root!.render(<FilesAccess api={meetings} />); });
  await flush();

  const section = container.querySelector('[data-bots-read-area="files"]');
  expect(section).not.toBeNull();
  expect(section!.textContent).toContain(FILES_ACCESS_STRINGS.off);

  const allowBtn = Array.from(section!.querySelectorAll("button")).find((b) => b.textContent === FILES_ACCESS_STRINGS.allow);
  expect(allowBtn).toBeDefined();
  await act(async () => { allowBtn!.click(); });
  await flush();

  expect(signedAreas).toEqual([["meetings", "files"]]);
  expect(setCalls).toEqual([{ area: "files", enabled: true }]);
});

test("ConnectAppsSection displays the Uploaded files row and counts it when backend reports files", async () => {
  restore = installDom();
  const { meetings, webAccess, setCalls } = makeApis({ meetings: "on", feed_chats: "off", files: "off" });
  const initialSettings = await meetings.readSettings();
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  function Harness() {
    const [settings, setSettings] = useState<ReadSettings | null>(initialSettings);
    return (
      <ConnectAppsSection
        meetings={meetings}
        webAccess={webAccess}
        readSettings={settings}
        revision={0}
        webRevision={0}
        onReadSettings={setSettings}
        onReadChanged={setSettings}
      />
    );
  }

  await act(async () => { root!.render(<Harness />); });
  await flush();

  const filesRow = container.querySelector('[data-connect-app-row="files"]');
  expect(filesRow).not.toBeNull();
  expect(filesRow!.textContent).toContain("Uploaded files");
  expect(container.querySelector("[data-connect-apps-count]")?.textContent).toBe("1 connected");

  const connectBtn = filesRow!.querySelector('[data-connect-action="connect"]') as HTMLButtonElement | null;
  expect(connectBtn).not.toBeNull();
  await act(async () => { connectBtn!.click(); });
  await flush();

  expect(setCalls).toEqual([{ area: "files", enabled: true }]);
  expect(container.querySelector("[data-connect-apps-count]")?.textContent).toBe("2 connected");
});

test("InlineAccessOffer parses and grants a files read_area offer", async () => {
  const offer = parseAccessOffer({ kind: "read_area", area: "files", reason: "ended" });
  expect(offer).toEqual({ kind: "read_area", area: "files", reason: "ended" });

  restore = installDom();
  const { meetings, setCalls } = makeApis({ meetings: "on", feed_chats: "on", files: "ended" });
  let granted = false;
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <InlineAccessOffer
        offer={offer!}
        meetings={meetings}
        onGranted={() => { granted = true; }}
        onDismiss={() => {}}
      />,
    );
  });
  await flush();

  expect(container.textContent).toContain(ACCESS_OFFER_STRINGS.filesTitle);
  expect(container.textContent).toContain(ACCESS_OFFER_STRINGS.filesEnded);
  const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === ACCESS_OFFER_STRINGS.allowFiles);
  expect(btn).toBeDefined();
  await act(async () => { btn!.click(); });
  await flush();

  expect(setCalls).toEqual([{ area: "files", enabled: true }]);
  expect(granted).toBe(true);
});

test("ensureDefaultTrustBotReads provisions files alongside meetings and feed_chats when backend supports it", async () => {
  const bulkCalls: string[][] = [];
  const delegated: string[][] = [];
  const freshSettings: ReadSettings = {
    serviceDid: "did:pkh:eip155:1:0x1111111111111111111111111111111111111111",
    expiresAt: null,
    grantCid: null,
    areas: { meetings: "off", feed_chats: "off", files: "off", telegram: "off" },
  };
  const ok = await ensureDefaultTrustBotReads(
    { hasPermissions: () => true } as never,
    {
      readSettings: async () => freshSettings,
      setReadAreas: async (areas, _grant: ReadGrant) => {
        bulkCalls.push([...areas]);
        return { ...freshSettings, areas: { meetings: "on", feed_chats: "on", files: "on", telegram: "off" } };
      },
      signReadGrant: async (_did, areas) => {
        delegated.push([...areas]);
        return { serialized: "{}", siwe: "siwe", signature: "0x" };
      },
    },
  );
  expect(ok).toBe(true);
  expect(delegated).toEqual([["meetings", "feed_chats", "files"]]);
  expect(bulkCalls).toEqual([["meetings", "feed_chats", "files"]]);
});
