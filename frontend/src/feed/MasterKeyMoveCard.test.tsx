import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { FIREFLIES, GMEET, GRANOLA, fakeTcw, withNamedKeyWrites, type FakeOptions } from "@/test/masterKeyTcw";
import {
  FEATURE_ACCESS_BUSY, FEATURE_ACCESS_CONTINUE, FEATURE_ACCESS_NOT_NOW, LEGACY_KEYS_FAILED, LEGACY_KEYS_MOVED, LEGACY_KEYS_TITLE,
  MASTER_MOVE_BODY, MASTER_MOVE_DECLINED, MASTER_MOVE_PARTIAL,
} from "@/lib/homeStrings";
import { __resetHomeWorkForTests, holdHomeWork, setHomeReauthorizing } from "@/lib/homeReauthorizing";
import { createMasterMoveStore, MASTER_MOVE_SNOOZE_DAYS, type MasterMoveStore } from "@/lib/masterKeyMove/snooze";
import { MasterKeyMoveCard } from "./MasterKeyMoveCard";

const NUDGE = "VITE_MASTER_KEY_NUDGE";
const env = import.meta.env as Record<string, unknown>;
const DAY = 86_400_000;

let restoreDom: () => void;
let restoreFlag: () => void;
let host: HTMLDivElement;
let root: Root;
let clock = Date.parse("2026-12-05T12:00:00Z");
let store: MasterMoveStore;
beforeEach(() => {
  env[NUDGE] = "true";
  restoreFlag = withNamedKeyWrites();
  restoreDom = installDom();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  clock = Date.parse("2026-12-05T12:00:00Z");
  const data = new Map<string, string>();
  store = createMasterMoveStore(() => ({ getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } }), () => clock);
});
afterEach(async () => {
  await act(async () => root.unmount());
  restoreDom();
  restoreFlag();
  __resetHomeWorkForTests();
  delete env[NUDGE];
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (label: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === label);
const click = async (label: string) => { await act(async () => { button(label)!.click(); }); await settle(); };
async function show(options: FakeOptions = {}, extra: { doneStatusMs?: number } = {}) {
  const fake = fakeTcw(options);
  await act(async () => root.render(<MasterKeyMoveCard tcw={fake.tcw} store={store} connect={fake.connect} {...extra} />));
  await settle();
  return fake;
}

describe("when the card shows", () => {
  test("not while probing: nothing renders until the probe has answered", async () => {
    const fake = fakeTcw();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const resealToKey = fake.tcw.secrets.vault.resealToKey!;
    fake.tcw.secrets.vault.resealToKey = async (...args: Parameters<typeof resealToKey>) => { await gate; return resealToKey(...args); };
    await act(async () => root.render(<MasterKeyMoveCard tcw={fake.tcw} store={store} connect={fake.connect} />));
    expect(host.textContent).toBe("");
    release();
    await settle();
    expect(host.textContent).toContain(LEGACY_KEYS_TITLE);
  });

  test("not for an unknown or a clean account, and neither ever prompts", async () => {
    const unknown = await show({ states: { [FIREFLIES]: "boom", [GRANOLA]: "current", [GMEET]: "absent" } });
    expect(host.textContent).toBe("");
    expect(unknown.log.requests).toEqual([]);
    await act(async () => root.render(null));
    const clean = await show({ states: { [FIREFLIES]: "current", [GRANOLA]: "absent", [GMEET]: "current" } });
    expect(host.textContent).toBe("");
    expect(clean.log.requests).toEqual([]);
  });

  test("for a legacy account, with the title and body, Continue and Not now as 44px targets", async () => {
    await show();
    expect(host.textContent).toContain(LEGACY_KEYS_TITLE);
    expect(host.textContent).toContain(MASTER_MOVE_BODY);
    for (const label of [FEATURE_ACCESS_CONTINUE, FEATURE_ACCESS_NOT_NOW]) expect(button(label)!.className).toContain("min-h-11");
  });

  test("flag off: nothing renders and nothing is probed", async () => {
    delete env[NUDGE];
    const fake = await show();
    expect(host.textContent).toBe("");
    expect(fake.log.probes).toBe(0);
    expect(fake.log.requests).toEqual([]);
  });
});

describe("the move", () => {
  test("Continue asks once, moves, says so, writes done, and the line goes away", async () => {
    const fake = await show({ approve: true }, { doneStatusMs: 5 });
    await click(FEATURE_ACCESS_CONTINUE);
    expect(fake.log.requests).toHaveLength(1);
    expect(host.textContent).toContain(LEGACY_KEYS_MOVED);
    expect(store.read(fake.tcw.did!).doneAt).toBeDefined();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(host.textContent).toBe("");
  });

  test("done is final: the next load probes clean and shows nothing", async () => {
    const fake = await show({ approve: true });
    await click(FEATURE_ACCESS_CONTINUE);
    await act(async () => root.render(null));
    await act(async () => root.render(<MasterKeyMoveCard tcw={fake.tcw} store={store} connect={fake.connect} />));
    await settle();
    expect(host.textContent).toBe("");
  });

  test("a stale done mark does not hide a key the probe still finds on the whole network", async () => {
    const fake = fakeTcw();
    store.markDone(fake.tcw.did!);
    await act(async () => root.render(<MasterKeyMoveCard tcw={fake.tcw} store={store} connect={fake.connect} />));
    await settle();
    expect(host.textContent).toContain(MASTER_MOVE_BODY);
    expect(store.read(fake.tcw.did!).doneAt).toBeUndefined();
  });

  test("a declined approval says when the card returns, snoozes, and touches nothing", async () => {
    const fake = await show({ approve: false });
    await click(FEATURE_ACCESS_CONTINUE);
    expect(host.textContent).toContain(MASTER_MOVE_DECLINED);
    expect(MASTER_MOVE_DECLINED).toContain(`${MASTER_MOVE_SNOOZE_DAYS} days`);
    expect(fake.log.reseals).toBe(0);
    expect(store.isSnoozed(fake.tcw.did!)).toBe(true);
    expect(button(FEATURE_ACCESS_CONTINUE)).toBeUndefined();
  });

  test("partial offers Try again, which finishes without a second approval", async () => {
    const failMove = [GRANOLA];
    const fake = await show({ approve: true, failMove });
    await click(FEATURE_ACCESS_CONTINUE);
    expect(host.textContent).toContain(MASTER_MOVE_PARTIAL);
    expect(store.read(fake.tcw.did!).doneAt).toBeUndefined();
    failMove.length = 0;
    await click("Try again");
    expect(host.textContent).toContain(LEGACY_KEYS_MOVED);
    expect(fake.log.requests).toHaveLength(1);
  });

  test("a failure says so and offers Try again", async () => {
    await show({ approve: true, failMove: [FIREFLIES, GRANOLA, GMEET] });
    await click(FEATURE_ACCESS_CONTINUE);
    expect(host.textContent).toContain(LEGACY_KEYS_FAILED);
    expect(button("Try again")).toBeDefined();
  });

  test("a recording or upload running holds Continue and asks nothing; OpenKey open holds it too", async () => {
    const fake = await show({ approve: true });
    let release!: () => void;
    await act(async () => { release = holdHomeWork("recording"); });
    expect(host.textContent).toContain(FEATURE_ACCESS_BUSY);
    expect((button(FEATURE_ACCESS_CONTINUE) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release());
    expect((button(FEATURE_ACCESS_CONTINUE) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => setHomeReauthorizing(true));
    expect((button(FEATURE_ACCESS_CONTINUE) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => setHomeReauthorizing(false));
    expect(fake.log.requests).toEqual([]);
  });
});

describe("Not now", () => {
  test("hides the card for a week for this owner only; a second owner still sees it", async () => {
    const first = await show({ did: "did:pkh:eip155:1:0xAAAA" });
    await click(FEATURE_ACCESS_NOT_NOW);
    expect(host.textContent).toBe("");
    expect(first.log.requests).toEqual([]);

    const probesBefore = first.log.probes;
    await act(async () => root.render(null));
    await act(async () => root.render(<MasterKeyMoveCard tcw={first.tcw} store={store} connect={first.connect} />));
    await settle();
    expect(host.textContent).toBe("");
    expect(first.log.probes).toBe(probesBefore);

    await act(async () => root.render(null));
    await show({ did: "did:pkh:eip155:1:0xBBBB" });
    expect(host.textContent).toContain(MASTER_MOVE_BODY);

    // The case of the owner's id does not matter, and after the week the card is back.
    await act(async () => root.render(null));
    clock += MASTER_MOVE_SNOOZE_DAYS * DAY - 1;
    expect(store.isSnoozed("DID:PKH:EIP155:1:0xaaaa")).toBe(true);
    clock += 2;
    await act(async () => root.render(null));
    await show({ did: "did:pkh:eip155:1:0xaaaa" });
    expect(host.textContent).toContain(MASTER_MOVE_BODY);
  });
});

describe("a stored snooze", () => {
  test("a hand-edited far-future value does not hide the card for longer than 7 days", async () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
    const capped = createMasterMoveStore(() => storage, () => clock);
    const fake = fakeTcw({ did: "did:pkh:eip155:1:0xcccc" });
    const name = "tcw.tc4549.master-key-nudge.did:pkh:eip155:1:0xcccc";
    data.set(name, JSON.stringify({ snoozedUntil: "2099-01-01T00:00:00.000Z" }));
    await act(async () => root.render(<MasterKeyMoveCard tcw={fake.tcw} store={capped} connect={fake.connect} />));
    await settle();
    expect(host.textContent).toBe("");
    expect(Date.parse(JSON.parse(data.get(name)!).snoozedUntil)).toBe(clock + MASTER_MOVE_SNOOZE_DAYS * DAY);
    // After the week the card is back, as for any other snooze.
    clock += MASTER_MOVE_SNOOZE_DAYS * DAY + 1;
    await act(async () => root.render(null));
    await act(async () => root.render(<MasterKeyMoveCard tcw={fake.tcw} store={capped} connect={fake.connect} />));
    await settle();
    expect(host.textContent).toContain(MASTER_MOVE_BODY);
  });
});
