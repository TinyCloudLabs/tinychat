import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { SESSION_ENDED_NOTICE } from "./sessionRestore";
import { useSessionEndedNotice } from "./useSessionEndedNotice";

// TC-4416: the signed-out notice for a refused session is told only when the server runs the account erase.
type Props = { signedOut: boolean; enabled: boolean };
const restores: Array<() => void> = [];
afterEach(() => { while (restores.length > 0) restores.pop()!(); });

async function mount(initial: Props) {
  restores.push(installDom());
  const shown: string[] = [];
  let mark: () => void = () => {};
  function Probe(props: Props) {
    mark = useSessionEndedNotice({ ...props, show: (notice) => shown.push(notice) });
    return null;
  }
  const host = document.createElement("div");
  const root: Root = createRoot(host);
  const render = (props: Props) => act(async () => root.render(<Probe {...props} />));
  await render(initial);
  return { shown, render, mark: () => act(async () => mark()) };
}

test("with the switch off a refused session is told nothing, however long the screen stays signed out", async () => {
  const page = await mount({ signedOut: true, enabled: false });
  await page.mark();
  await page.render({ signedOut: true, enabled: false });
  expect(page.shown).toEqual([]);
});

test("with the switch on the notice is shown once, when the session ended signed out", async () => {
  const page = await mount({ signedOut: true, enabled: true });
  await page.mark();
  expect(page.shown).toEqual([SESSION_ENDED_NOTICE]);
  await page.render({ signedOut: true, enabled: true });
  expect(page.shown).toEqual([SESSION_ENDED_NOTICE]);
});

test("the notice waits for the switch to be known and is shown when it turns out to be on", async () => {
  const page = await mount({ signedOut: true, enabled: false });
  await page.mark();
  expect(page.shown).toEqual([]);
  await page.render({ signedOut: true, enabled: true });
  expect(page.shown).toEqual([SESSION_ENDED_NOTICE]);
});

test("a person who signed in before the switch was known is not shown the notice afterwards", async () => {
  const page = await mount({ signedOut: true, enabled: false });
  await page.mark();
  await page.render({ signedOut: false, enabled: false });
  await page.render({ signedOut: true, enabled: true });
  expect(page.shown).toEqual([]);
});

test("nothing is shown when no session ended", async () => {
  const page = await mount({ signedOut: true, enabled: true });
  await page.render({ signedOut: true, enabled: true });
  expect(page.shown).toEqual([]);
});
