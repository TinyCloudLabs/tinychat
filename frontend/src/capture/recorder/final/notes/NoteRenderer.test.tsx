import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { NoteRenderer } from "./NoteRenderer";

let restore: (() => void) | undefined;
const mounted = new Set<{ root: Root; host: HTMLElement }>();
afterEach(async () => {
  for (const { root, host } of mounted) { await act(async () => root.unmount()); host.remove(); }
  mounted.clear();
  restore?.();
  restore = undefined;
});

async function render(md: string, noteId?: string) {
  restore ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.add({ root, host });
  await act(async () => root.render(<NoteRenderer md={md} noteId={noteId} />));
  for (let i = 0; i < 200 && !host.querySelector(".fmd"); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(host.querySelector(".fmd")).not.toBeNull();
  return host;
}

const CHART = "https://one.example/leak?d=FAKE-OWNER-DATA-1234";
const LOGO = "https://one.example/logo.png";
const NOTE = `Summary\n\n![chart](${CHART})\n\n![logo](${LOGO})\n\n![other](https://two.example/o.png)`;
const rowFor = (host: HTMLElement, address: string) =>
  [...host.querySelectorAll<HTMLElement>(".nt-fmd-images")].find((row) => row.querySelector(".nt-fmd-address")?.textContent === address);
const allowFor = (host: HTMLElement, address: string) => rowFor(host, address)?.querySelector("button");
const srcs = (host: HTMLElement) => [...host.querySelectorAll("img")].map((image) => image.getAttribute("src"));

test("a note loads no image until the owner allows that exact address, and shows the full address to allow", async () => {
  const host = await render(NOTE, "note-1");
  expect(host.querySelectorAll("img, [src], [srcset]")).toHaveLength(0);
  for (const address of [CHART, LOGO, "https://two.example/o.png"]) expect(rowFor(host, address)).toBeDefined();
  await act(async () => { allowFor(host, CHART)!.click(); });
  expect(srcs(host)).toEqual([CHART]);
  expect(rowFor(host, CHART)).toBeUndefined();
  expect(host.textContent).toContain("Image not loaded: other (two.example)");
});

test("allowing one image does not allow another image on the same host", async () => {
  const host = await render(NOTE, "note-same-host");
  await act(async () => { allowFor(host, CHART)!.click(); });
  expect(srcs(host)).toEqual([CHART]);
  expect(rowFor(host, LOGO)).toBeDefined(); // still asks, on the same host
  expect(host.textContent).toContain("Image not loaded: logo (one.example)");
  await act(async () => { allowFor(host, LOGO)!.click(); });
  expect(srcs(host)).toEqual([CHART, LOGO]);
});

test("an address that appears twice in a note is asked once, and one Allow shows both", async () => {
  const host = await render(`![a](${LOGO})\n\ntext\n\n![b](${LOGO})`, "note-twice");
  expect([...host.querySelectorAll(".nt-fmd-images")]).toHaveLength(1);
  await act(async () => { allowFor(host, LOGO)!.click(); });
  expect(srcs(host)).toEqual([LOGO, LOGO]);
});

test("the choice is remembered for that note and for no other", async () => {
  const first = await render(NOTE, "note-remember");
  await act(async () => { allowFor(first, CHART)!.click(); });
  expect(first.querySelectorAll("img")).toHaveLength(1);
  const again = await render(NOTE, "note-remember");
  expect(srcs(again)).toEqual([CHART]);
  const other = await render(NOTE, "note-other");
  expect(other.querySelectorAll("img")).toHaveLength(0);
  expect(rowFor(other, CHART)).toBeDefined();
});

test("the held-back line shows the address, says who will see it and what the address can hold, and is read aloud as written", async () => {
  const host = await render(NOTE, "note-words");
  const row = rowFor(host, CHART)!;
  const reason = "one.example will see that you opened this note, and the address above can include text from the note.";
  expect(row.textContent).toBe(`Load this image?${CHART}${reason}Load`);
  expect(row.getAttribute("aria-label")).toBe(`Load this image? ${CHART} ${reason}`);
  const button = row.querySelector("button")!;
  expect(button.textContent?.trim()).toBe("Load");
  expect(button.getAttribute("aria-label")).toBe("Load this image");
});
