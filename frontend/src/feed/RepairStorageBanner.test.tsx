// Home's "repair storage settings" card (incident 2026-11-30): shown only for an incomplete record, and what each repair
// answer does to it. Nothing here depends on the finish-setup kill switch, left at its default (off).
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { reportRegistryPublishError, type RegistryRepairClient, type RegistryRepairOutcome } from "@/lib/registryConsent/adapter";
import { REPAIR_STORAGE_BANNER_COPY } from "@/lib/registryConsent/copy";
import { repairBannerVisible, repairStorageSettings } from "@/lib/registryConsent/repair";
import { fakeRepairSdk, fakeSdk } from "@/lib/registryConsent/testClient.fixture";
import { RepairStorageBanner } from "./RepairStorageBanner";

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

const copy = REPAIR_STORAGE_BANNER_COPY;
/** The gate with the app able to open TinyCloud One (the web), reading the fake's record. */
const visible = (tcw: RegistryRepairClient | null) => repairBannerVisible(tcw, undefined, () => true);

type Props = Parameters<typeof RepairStorageBanner>[0];

async function mount(props: Props) {
  restore = installDom();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (next: Props) => act(async () => root!.render(<RepairStorageBanner visible={visible} {...next} />));
  await render(props);
  return {
    text: () => container.textContent ?? "",
    shown: () => container.querySelector("[data-testid=repair-storage-banner]") !== null,
    button: () => container.querySelector("button"),
    click: () => act(async () => { container.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); }),
    render,
  };
}

/** A promise the test settles by hand, to hold an answer until after the account changed. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("when the repair card shows", () => {
  for (const state of ["complete", "absent", "unavailable"] as const) {
    test(`hidden for a record that is ${state}`, async () => {
      const view = await mount({ tcw: fakeRepairSdk(state).client });
      expect(view.text()).toBe("");
    });
  }

  test("hidden for an SDK without the repair", async () => {
    const view = await mount({ tcw: fakeSdk().client });
    expect(view.text()).toBe("");
  });

  test("hidden signed out", async () => {
    const view = await mount({ tcw: null });
    expect(view.text()).toBe("");
  });

  test("shown for an incomplete record, with the public record words and the button", async () => {
    const view = await mount({ tcw: fakeRepairSdk("incomplete").client });
    expect(view.shown()).toBe(true);
    expect(view.text()).toContain(copy.lead);
    expect(view.text()).toContain(copy.support);
    expect(view.text()).toContain("public record");
    expect(view.button()?.textContent).toBe(copy.action);
  });
});

describe("the repair answer", () => {
  for (const outcome of ["repaired", "already-complete"] as const) {
    test(`"${outcome}" hides the card and says the settings were updated, briefly`, async () => {
      const sdk = fakeRepairSdk("incomplete", outcome);
      const view = await mount({ tcw: sdk.client, repair: (tcw) => repairStorageSettings(tcw, "https://tinycloud.one", async () => {}), repairedStatusMs: 20 });
      await view.click();
      expect(view.shown()).toBe(false);
      expect(view.text()).toBe(copy.repaired);
      expect(sdk.log).toEqual(["inspect(0)", "repair(0)"]);
      await act(async () => { await new Promise((done) => setTimeout(done, 40)); });
      expect(view.text()).toBe("");
    });
  }

  test(`"absent" hides the card and says nothing (finish setup handles it)`, async () => {
    const view = await mount({ tcw: fakeRepairSdk("incomplete", "absent").client, repair: (tcw) => repairStorageSettings(tcw, "https://tinycloud.one", async () => {}) });
    await view.click();
    expect(view.text()).toBe("");
  });

  test(`"needs-one" sends the owner to TinyCloud One and keeps the card`, async () => {
    const opened: string[] = [];
    const view = await mount({ tcw: fakeRepairSdk("incomplete", "needs-one").client, repair: (tcw) => repairStorageSettings(tcw, "https://chat.tinycloud.xyz", async (origin) => { opened.push(origin); }) });
    await view.click();
    expect(opened).toEqual(["https://chat.tinycloud.xyz"]);
    expect(view.shown()).toBe(true);
    expect(view.text()).not.toContain(copy.failed);
    expect(view.button()?.textContent).toBe(copy.action);
  });

  test(`"unavailable" keeps the card with a plain error, and Try again repairs`, async () => {
    const answers: RegistryRepairOutcome[] = ["unavailable", "repaired"];
    const view = await mount({ tcw: fakeRepairSdk("incomplete").client, repair: async () => answers.shift()! });
    await view.click();
    expect(view.shown()).toBe(true);
    expect(view.text()).toContain(copy.failed);
    expect(view.button()?.textContent).toBe(copy.retry);
    await view.click();
    expect(view.text()).toBe(copy.repaired);
  });

  test("a refused signature (the SDK throws) keeps the card with a plain error", async () => {
    const refusing = { ...fakeRepairSdk("incomplete").client, repairOwnerRegistryRecord: async (): Promise<RegistryRepairOutcome> => { throw new Error("signature refused"); } };
    const view = await mount({ tcw: refusing, repair: (tcw) => repairStorageSettings(tcw, "https://tinycloud.one", async () => {}) });
    await view.click();
    expect(view.shown()).toBe(true);
    expect(view.text()).toContain(copy.failed);
    expect(view.button()?.textContent).toBe(copy.retry);
  });

  test("closing OpenKey's approval returns the card to its idle state with no error, and the next tap asks again", async () => {
    let asked = 0;
    // The SDK gives the signer's error to its error hook and answers "unavailable".
    const cancelling = { ...fakeRepairSdk("incomplete").client, repairOwnerRegistryRecord: async (): Promise<RegistryRepairOutcome> => {
      asked += 1;
      if (asked > 1) return "repaired";
      reportRegistryPublishError(Object.assign(new Error("closed"), { code: "USER_CANCELLED" }));
      return "unavailable";
    } };
    const view = await mount({ tcw: cancelling, repair: (tcw) => repairStorageSettings(tcw, "https://tinycloud.one", async () => {}) });
    const idle = view.text();
    await view.click();
    expect(view.text()).toBe(idle);
    expect(view.button()?.textContent).toBe(copy.action);
    expect(view.button()?.disabled).toBe(false);
    await view.click();
    expect(view.text()).toBe(copy.repaired);
  });

  test("a failure the SDK reports to its error hook keeps the plain error and Try again", async () => {
    const failing = { ...fakeRepairSdk("incomplete").client, repairOwnerRegistryRecord: async (): Promise<RegistryRepairOutcome> => {
      reportRegistryPublishError(new Error("registry 503"));
      return "unavailable";
    } };
    const view = await mount({ tcw: failing, repair: (tcw) => repairStorageSettings(tcw, "https://tinycloud.one", async () => {}) });
    await view.click();
    expect(view.text()).toContain(copy.failed);
    expect(view.button()?.textContent).toBe(copy.retry);
  });

  test("the button is disabled while the repair runs, so one tap asks once", async () => {
    const answer = deferred<RegistryRepairOutcome>();
    let asked = 0;
    const view = await mount({ tcw: fakeRepairSdk("incomplete").client, repair: () => { asked += 1; return answer.promise; } });
    await view.click();
    expect(view.button()?.disabled).toBe(true);
    expect(view.button()?.textContent).toBe(copy.working);
    await view.click();
    expect(asked).toBe(1);
    await act(async () => answer.resolve("repaired"));
    expect(view.text()).toBe(copy.repaired);
  });
});

describe("when the account changes", () => {
  test("the new account's record is read, and its answer decides the card", async () => {
    const first = fakeRepairSdk("incomplete");
    const second = fakeRepairSdk("complete", "repaired", "did:pkh:eip155:1:0x00000000000000000000000000000000000b0b01");
    const view = await mount({ tcw: first.client });
    expect(view.shown()).toBe(true);
    await view.render({ tcw: second.client });
    expect(view.text()).toBe("");
    expect(second.log).toEqual(["inspect(0)"]);
  });

  test("a read that answers after the account changed never shows the card for the next account", async () => {
    const late = deferred<boolean>();
    const first = fakeRepairSdk("incomplete");
    const second = fakeRepairSdk("complete", "repaired", "did:pkh:eip155:1:0x00000000000000000000000000000000000b0b01");
    const gate = (tcw: RegistryRepairClient | null) => tcw === first.client ? late.promise : visible(tcw);
    const view = await mount({ tcw: first.client, visible: gate });
    await view.render({ tcw: second.client, visible: gate });
    await act(async () => late.resolve(true));
    expect(view.text()).toBe("");
  });

  test("a repair that answers after the account changed does not touch the next account's card", async () => {
    const answer = deferred<RegistryRepairOutcome>();
    const first = fakeRepairSdk("incomplete");
    const second = fakeRepairSdk("incomplete", "repaired", "did:pkh:eip155:1:0x00000000000000000000000000000000000b0b01");
    const repair = () => answer.promise;
    const view = await mount({ tcw: first.client, repair });
    await view.click();
    await view.render({ tcw: second.client, repair });
    expect(view.shown()).toBe(true);
    expect(view.button()?.textContent).toBe(copy.action);
    await act(async () => answer.resolve("unavailable"));
    expect(view.text()).not.toContain(copy.failed);
    expect(view.button()?.textContent).toBe(copy.action);
    expect(view.button()?.disabled).toBe(false);
  });
});
