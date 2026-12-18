import { afterEach, describe, expect, jest, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { listVaultFiles, uploadVaultFile } from "@/lib/vaultFiles/vaultFileStore";
import { MAIN_BOT } from "@/bots/BotAvatar";
import { botsNavStore, type BotsNavState } from "@/bots/botsNav";
import {
  clearMainBotBridge, mainBotBridgeStore, readPendingMainDraft, setPendingMainDraft, takePendingMainSend, type MainBotBridge,
} from "@/bots/mainBotBridge";
import { installDom } from "@/test/dom";
import { FeedCardView, FeedViewEntries, useFeedChat, useFeedVaultFiles } from "./FeedView";
import { parseFeed } from "./feedData";

const at = "2026-10-25T12:00:00Z";
const key = "aster/2026-10/2026-10-25T120000Z-note";
const base = { key, value: { v: 1, at, render: "post", lead: { text: "A little note." }, source: { label: "Notebook", url: "https://example.org/notebook" } } };
const profile = { key: "aster/profile", value: { v: 1, name: "Aster", client: "sample", about: "Notes" } };
const card = (value: object, suffix: string) => parseFeed([profile, { key: `aster/2026-10/2026-10-25T120000Z-${suffix}`, value: { ...base.value, ...value } }])[0]!;
let restore: (() => void) | undefined;
const originalFetch = globalThis.fetch;
afterEach(() => { jest.useRealTimers(); globalThis.fetch = originalFetch; restore?.(); restore = undefined; });

async function mount(realEntries: unknown[] = []) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<FeedViewEntries realEntries={realEntries} />));
  return { host, showReal: (entries: unknown[]) => act(async () => root.render(<FeedViewEntries realEntries={entries} />)), unmount: () => act(async () => root.unmount()) };
}
const flush = async () => { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); };

test("first-use prompts require the active owner's private Main and cannot queue a future send in Classic", async () => {
  restore = installDom();
  const root = createRoot(document.createElement("div"));
  const account = "did:example:owner";
  const sent: string[] = [];
  const nav: BotsNavState = {
    ownerDid: account, selected: "main", chats: null, chatShown: false,
    newBot: { enabled: false, counter: null, reason: null, open: () => {} },
    bots: [{ key: "main", name: "Primary", face: MAIN_BOT, environment: "private" }],
  };
  const bridge: MainBotBridge = {
    account, asks: {} as MainBotBridge["asks"], working: false,
    sendMain: text => { sent.push(text); },
  };
  const live: { ask?: ReturnType<typeof useFeedChat> } = {};
  function Probe() {
    live.ask = useFeedChat(account);
    return null;
  }
  try {
    setPendingMainDraft(account, "Unsent draft");
    await act(async () => root.render(<MemoryRouter><Probe /></MemoryRouter>));
    expect(live.ask).toBeUndefined();
    await act(async () => {
      botsNavStore.set(nav);
      mainBotBridgeStore.set({ ...bridge, account: "did:example:other" });
    });
    expect(live.ask).toBeUndefined();
    await act(async () => mainBotBridgeStore.set(bridge));
    const ask = live.ask!;
    await act(async () => { expect(ask("Meeting summary")).toBe(true); });
    await act(async () => botsNavStore.set({ ...nav, bots: [{ ...nav.bots[0]!, environment: "regular" }] }));
    expect(live.ask).toBeUndefined();
    expect(ask("Private file")).toBe(false);
    await act(async () => { mainBotBridgeStore.set(null); botsNavStore.set(null); });
    expect(ask("Late welcome note")).toBe(false);
    expect(takePendingMainSend(account)).toBeNull();
    expect(readPendingMainDraft(account)).toBe("Unsent draft");
    expect(sent).toEqual(["Meeting summary"]);
  } finally {
    await act(async () => root.unmount());
    clearMainBotBridge();
    botsNavStore.set(null);
  }
});

test("a late Feed vault listing preserves new uploads once and cannot restore a deleted file", async () => {
  restore = installDom();
  const root = createRoot(document.createElement("div"));
  const entries = new Map<string, string>();
  const tcw = {
    spaceId: "test",
    kv: {
      get: async (key: string) => entries.has(key)
        ? { ok: true, data: { data: entries.get(key) } }
        : { ok: false, error: { code: "KV_NOT_FOUND" } },
      put: async (key: string, value: string) => { entries.set(key, value); return { ok: true }; },
      delete: async (key: string) => { entries.delete(key); return { ok: true }; },
    },
  } as unknown as TinyCloudWeb;
  const file = (name: string) => new window.File([name], name, { type: "text/plain" });
  let vault!: ReturnType<typeof useFeedVaultFiles>;
  function Probe() { vault = useFeedVaultFiles(tcw); return null; }
  try {
    await uploadVaultFile(tcw, file("older.txt"));
    await act(async () => root.render(<Probe />));
    const applyFiles = vault.beginListing();
    await act(async () => { await vault.handleUploadVaultFile(file("first.txt")); });
    const delayed = await listVaultFiles(tcw);
    await act(async () => { await vault.handleUploadVaultFile(file("second.txt")); });
    await act(async () => applyFiles(delayed));
    expect(vault.uploadedFiles.map(item => item.name)).toEqual(["second.txt", "first.txt", "older.txt"]);
    expect(vault.uploadedFiles[0]?.excerpt).toBe("second.txt");
    expect(vault.uploadedFiles[0]).not.toHaveProperty("extractedText");

    const applyStale = vault.beginListing();
    const beforeDelete = await listVaultFiles(tcw);
    await act(async () => vault.handleDeleteVaultFile(beforeDelete[0]!.id));
    await act(async () => applyStale(beforeDelete));
    expect(vault.uploadedFiles.map(item => item.name)).toEqual(["first.txt", "older.txt"]);
  } finally {
    await act(async () => root.unmount());
  }
});

describe("built-in feed cards", () => {
  test("all five renderers show lead, profile and source; thread replies, article title and link work", () => {
    const variants = [
      card({}, "post"),
      card({ render: "image", lead: { text: "Caption", image: "aster/assets/shapes.svg" } }, "image"),
      card({ render: "thread", replies: [{ text: "Second thought" }] }, "thread"),
      card({ render: "article", title: "Short article" }, "article"),
      card({ render: "link", url: "https://example.org/story" }, "link"),
    ];
    const html = variants.map((item) => renderToStaticMarkup(<FeedCardView card={item} />));
    for (const item of html) { expect(item).toContain("Aster"); expect(item).toContain("Notebook"); expect(item).toContain("Sample content"); }
    expect(html[1]).toContain("Caption");
    expect(html[2]).toContain("Second thought");
    expect(html[3]).toContain("Short article");
    expect(html[4]).toContain('rel="noopener noreferrer"');
  });

  test("sample image key resolves only to its bundled local asset", () => {
    const [image] = parseFeed([
      { key: "birch/profile", value: { v: 1, name: "Birch", client: "sample", about: "Images" } },
      { key: "birch/2026-10/2026-10-25T120000Z-shapes", value: { v: 1, at, render: "image", lead: { text: "Abstract shapes", image: "birch/assets/shapes.svg" } } },
    ]);
    const html = renderToStaticMarkup(<FeedCardView card={image!} />);
    expect(html).toContain('src="/home-feed-shapes.svg"');
    expect(html).toContain('alt="Abstract shapes"');
    expect(html).not.toContain("https://");
  });

  test("unknown renderer and unsafe link keep lead without unsafe click target; source ref is plain text", () => {
    const unknown = renderToStaticMarkup(<FeedCardView card={card({ render: "video", source: { label: "Record", ref: "other/entry" } }, "video")} />);
    const link = renderToStaticMarkup(<FeedCardView card={card({ render: "link", url: "javascript:alert(1)", source: undefined }, "link")} />);
    expect(unknown).toContain("A little note.");
    expect(unknown).toContain("other/entry");
    expect(unknown).not.toContain("<a ");
    expect(link).not.toContain("<a ");
  });

  test("article without body still shows title and lead; remote media key never produces an image", () => {
    const article = renderToStaticMarkup(<FeedCardView card={card({ render: "article", title: "Readable" }, "article")} />);
    const image = renderToStaticMarkup(<FeedCardView card={card({ render: "image", lead: { text: "Caption", image: "https://example.org/track.png" } }, "image")} />);
    expect(article).toContain("Readable");
    expect(article).toContain("A little note.");
    expect(image).not.toContain("<img");
  });

  test("source url renders as an external link; source ref renders as plain text, never a link", () => {
    const linked = renderToStaticMarkup(<FeedCardView card={card({ source: { label: "Notebook", url: "https://example.org/notebook" } }, "linked")} />);
    const referenced = renderToStaticMarkup(<FeedCardView card={card({ source: { label: "Record", ref: "weight/2026-10/2026-10-25T120000Z-note" } }, "referenced")} />);
    expect(linked).toContain('href="https://example.org/notebook"');
    expect(linked).toContain('rel="noopener noreferrer"');
    expect(referenced).toContain("Record");
    expect(referenced).toContain("weight/2026-10/2026-10-25T120000Z-note");
    expect(referenced).not.toContain("<a ");
    expect(referenced).not.toContain("href=");
  });

  test("card without a valid source shows no source line but keeps the lead", () => {
    const html = renderToStaticMarkup(<FeedCardView card={card({ source: { label: "Record" } }, "label-only")} />);
    expect(html).toContain("A little note.");
    expect(html).not.toContain("Source:");
  });
});

describe("visible sample polling", () => {
  test("shows get-started and dummy cards, switching to real entries removes both", async () => {
    globalThis.fetch = (async () => Response.json([profile, base])) as typeof fetch;
    const view = await mount();
    await flush();
    expect(view.host.textContent).toContain("Get started");
    expect(view.host.textContent).toContain("Ask your agent to post to your feed. Its cards show up here.");
    expect(view.host.textContent).toContain("Sample content");
    await view.showReal([{ ...base, value: { ...base.value, lead: { text: "Real card" } } }]);
    expect(view.host.textContent).toContain("Real card");
    expect(view.host.textContent).not.toContain("Sample content");
    expect(view.host.textContent).not.toContain("Get started");
    await view.unmount();
  });

  test("loads immediately, pauses when hidden, resumes once visible, and aborts on unmount", async () => {
    jest.useFakeTimers();
    const signals: AbortSignal[] = [];
    const held = Promise.withResolvers<Response>();
    globalThis.fetch = (async (_url, init) => { signals.push(init?.signal as AbortSignal); return signals.length === 1 ? Response.json([profile, base]) : held.promise; }) as typeof fetch;
    const view = await mount(); await flush();
    expect(signals).toHaveLength(1);
    expect(view.host.textContent).toContain("A little note.");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    jest.advanceTimersByTime(90_000); await flush(); expect(signals).toHaveLength(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(signals).toHaveLength(2);
    await view.unmount(); expect(signals[1]?.aborted).toBe(true);
  });

  test("hiding aborts pending fetch and ignores its late completion", async () => {
    jest.useFakeTimers();
    const held = Promise.withResolvers<Response>();
    let signal: AbortSignal | undefined; let calls = 0;
    globalThis.fetch = (async (_url, init) => { calls++; signal = init?.signal as AbortSignal; return held.promise; }) as typeof fetch;
    const view = await mount(); expect(calls).toBe(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(signal?.aborted).toBe(true);
    held.resolve(Response.json([profile, base])); await flush();
    expect(view.host.textContent).not.toContain("A little note.");
    jest.advanceTimersByTime(90_000); expect(calls).toBe(1);
    await view.unmount();
  });

  test("held request never overlaps; last good cards remain after failed refresh", async () => {
    jest.useFakeTimers(); let calls = 0;
    const held = Promise.withResolvers<Response>();
    globalThis.fetch = (async () => ++calls === 1 ? Response.json([profile, base]) : held.promise) as typeof fetch;
    const view = await mount(); await flush();
    jest.advanceTimersByTime(30_000); await flush(); expect(calls).toBe(2);
    jest.advanceTimersByTime(90_000); await flush(); expect(calls).toBe(2);
    held.reject(new Error("offline")); await flush();
    expect(view.host.textContent).toContain("A little note.");
    expect(view.host.textContent).toContain("Couldn't refresh");
    await view.unmount();
  });

  test("first-load failure retries once and missing sample shows get-started plus empty", async () => {
    let calls = 0;
    globalThis.fetch = (async () => ++calls === 1 ? new Response("offline", { status: 503 }) : new Response("missing", { status: 404 })) as typeof fetch;
    const view = await mount(); await flush();
    expect(view.host.textContent).toContain("Couldn't load the sample cards.");
    const retry = [...view.host.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    await act(async () => retry!.click()); await flush();
    expect(calls).toBe(2);
    expect(view.host.textContent).toContain("Nothing here yet");
    expect(view.host.textContent).toContain("Get started");
    await view.unmount();
  });

});
