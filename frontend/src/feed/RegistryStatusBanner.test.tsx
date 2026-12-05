import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { installDom } from "@/test/dom";
import type { OwnerRegistryRecordState, RegistryRepairOutcome } from "@/lib/registryConsent/adapter";
import { FINISH_SETUP_BANNER_COPY, FINISH_SETUP_NOTICE_COPY, REPAIR_STORAGE_BANNER_COPY } from "@/lib/registryConsent/copy";
import type { DismissedStore } from "@/lib/registryConsent/dismissed";
import {
  FINISH_SETUP_CARD_STATE,
  FINISH_SETUP_INTENT_SEARCH,
  publishRegistryRecord,
  type RegistryPublishEnv,
} from "@/lib/registryConsent/intent";
import { repairStorageSettings } from "@/lib/registryConsent/repair";
import { createSetupPendingStore, type SetupPendingStore } from "@/lib/registryConsent/setupPending";
import { resolveRegistryStatusBanner, type RegistryStatusClient } from "@/lib/registryConsent/statusBanner";
import { fakeRegistrySdk, memoryDismissedStore, OWNER_DID } from "@/lib/registryConsent/testClient.fixture";
import { RegistryStatusBanner, type RegistryStatusBannerProps } from "./RegistryStatusBanner";

// Radix portals do not attach in happy-dom: use an inline dialog stand-in for shell cohesion tests.
const actualDialog = { ...(await import("../components/ui/dialog")) };
afterAll(() => { mock.module("../components/ui/dialog", () => actualDialog); });
type Kids = { children?: ReactNode };
mock.module("../components/ui/dialog", () => ({
  ...actualDialog,
  Dialog: (props: { open: boolean; onOpenChange?: (open: boolean) => void } & Kids) => (props.open
    ? <div role="dialog">{props.children}</div>
    : null),
  DialogContent: (props: { "data-testid"?: string } & Kids) => <div data-testid={props["data-testid"]}>{props.children}</div>,
  DialogHeader: (props: Kids) => <div>{props.children}</div>,
  DialogTitle: (props: Kids) => <h2>{props.children}</h2>,
  DialogDescription: (props: Kids) => <p>{props.children}</p>,
  DialogFooter: (props: Kids) => <div>{props.children}</div>,
}));
const { FinishSetupLinkHost } = await import("../shell/FinishSetupNotice");

const savedFlag = import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH;
let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
  import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = savedFlag;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

let currentSearch = "";
let currentRouterState: unknown = null;
function LocationProbe() {
  const location = useLocation();
  currentSearch = location.search;
  currentRouterState = location.state;
  return null;
}

const BANNER_SELECTOR = '[data-testid="repair-storage-banner"], [data-testid="finish-setup-banner"]';

async function mountBanner(
  props: Omit<RegistryStatusBannerProps, "dismissed" | "pending"> & {
    dismissed?: DismissedStore;
    pending?: SetupPendingStore;
    canOpenSetupLink?: () => boolean;
  },
) {
  restore = installDom();
  currentSearch = "";
  currentRouterState = null;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const dismissed = props.dismissed ?? memoryDismissedStore();
  const canOpenSetupLink = props.canOpenSetupLink ?? (() => true);
  const pending = props.pending ?? createSetupPendingStore(dismissed, canOpenSetupLink);
  const defaultResolve = (client: RegistryStatusClient | null) =>
    resolveRegistryStatusBanner(client, { canOpenSetupLink, dismissed });

  const render = (next: Partial<RegistryStatusBannerProps>) =>
    act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/chat/feed"]}>
          <LocationProbe />
          <RegistryStatusBanner
            dismissed={dismissed}
            pending={pending}
            resolve={props.resolve ?? defaultResolve}
            {...props}
            {...next}
          />
        </MemoryRouter>,
      );
    });

  await render({});
  return {
    container,
    dismissed,
    pending,
    text: () => container.textContent ?? "",
    banners: () => container.querySelectorAll(BANNER_SELECTOR),
    taggedBanners: () => container.querySelectorAll("[data-registry-status-banner]"),
    repairBanner: () => container.querySelector('[data-testid="repair-storage-banner"]'),
    finishSetupBanner: () => container.querySelector('[data-testid="finish-setup-banner"]'),
    button: () => container.querySelector("button"),
    clickButton: (label?: string) => act(async () => {
      const buttons = [...container.querySelectorAll("button")];
      const target = label ? buttons.find((button) => button.textContent === label) : buttons[0];
      target!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }),
    render,
  };
}

describe("RegistryStatusBanner mutual exclusion across all states", () => {
  const matrix: readonly {
    label: string;
    state: OwnerRegistryRecordState;
    flagOn: boolean;
    dismissedBefore?: boolean;
    expectedBanner: "repair" | "finish-setup" | "none";
  }[] = [
    { label: "incomplete + flag ON renders only Repair CTA", state: "incomplete", flagOn: true, expectedBanner: "repair" },
    { label: "incomplete + flag OFF renders only Repair CTA", state: "incomplete", flagOn: false, expectedBanner: "repair" },
    { label: "incomplete + flag ON + dismissed still renders only Repair CTA", state: "incomplete", flagOn: true, dismissedBefore: true, expectedBanner: "repair" },
    { label: "absent + flag ON renders only Finish setup CTA", state: "absent", flagOn: true, expectedBanner: "finish-setup" },
    { label: "absent + flag OFF renders nothing", state: "absent", flagOn: false, expectedBanner: "none" },
    { label: "absent + flag ON + dismissed renders nothing", state: "absent", flagOn: true, dismissedBefore: true, expectedBanner: "none" },
    { label: "complete + flag ON renders nothing", state: "complete", flagOn: true, expectedBanner: "none" },
    { label: "complete + flag OFF renders nothing", state: "complete", flagOn: false, expectedBanner: "none" },
    { label: "unavailable + flag ON renders nothing", state: "unavailable", flagOn: true, expectedBanner: "none" },
    { label: "unavailable + flag OFF renders nothing", state: "unavailable", flagOn: false, expectedBanner: "none" },
  ];

  for (const row of matrix) {
    test(row.label, async () => {
      import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = row.flagOn ? "true" : "false";
      const dismissed = memoryDismissedStore();
      if (row.dismissedBefore) dismissed.write(OWNER_DID);
      const sdk = fakeRegistrySdk(row.state);
      const view = await mountBanner({ tcw: sdk.client, dismissed });

      expect(view.banners().length).toBeLessThanOrEqual(1);
      expect(view.taggedBanners().length).toBe(view.banners().length);

      if (row.expectedBanner === "repair") {
        expect(view.banners()).toHaveLength(1);
        expect(view.repairBanner()).not.toBeNull();
        expect(view.finishSetupBanner()).toBeNull();
        expect(view.text()).toContain(REPAIR_STORAGE_BANNER_COPY.lead);
        expect(view.button()?.textContent).toBe(REPAIR_STORAGE_BANNER_COPY.action);
      } else if (row.expectedBanner === "finish-setup") {
        expect(view.banners()).toHaveLength(1);
        expect(view.finishSetupBanner()).not.toBeNull();
        expect(view.repairBanner()).toBeNull();
        expect(view.text()).toContain(FINISH_SETUP_BANNER_COPY.lead);
        expect(view.button()?.textContent).toBe(FINISH_SETUP_BANNER_COPY.action);
      } else {
        expect(view.banners()).toHaveLength(0);
        expect(view.text()).toBe("");
      }
    });
  }

  for (const flagOn of [true, false]) {
    test(`loading state (unresolved inspect) renders nothing with flag ${flagOn ? "ON" : "OFF"}`, async () => {
      import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = flagOn ? "true" : "false";
      const pendingInspect = deferred<OwnerRegistryRecordState>();
      const sdk = fakeRegistrySdk("incomplete");
      const view = await mountBanner({
        tcw: sdk.client,
        resolve: (client) => resolveRegistryStatusBanner(client, {
          canOpenSetupLink: () => true,
          dismissed: memoryDismissedStore(),
          inspect: () => pendingInspect.promise,
        }),
      });
      expect(view.banners()).toHaveLength(0);
      expect(view.text()).toBe("");
      await act(async () => pendingInspect.resolve("incomplete"));
      expect(view.banners()).toHaveLength(1);
      expect(view.repairBanner()).not.toBeNull();
    });

    test(`error state (rejected resolve) renders nothing with flag ${flagOn ? "ON" : "OFF"}`, async () => {
      import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = flagOn ? "true" : "false";
      const sdk = fakeRegistrySdk("incomplete");
      const view = await mountBanner({
        tcw: sdk.client,
        resolve: async () => { throw new Error("lookup failed"); },
      });
      expect(view.banners()).toHaveLength(0);
      expect(view.text()).toBe("");
    });
  }

  test("signed out and desktop (cannot open setup link) render nothing", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const signedOut = await mountBanner({ tcw: null });
    expect(signedOut.banners()).toHaveLength(0);

    await act(async () => root!.unmount());
    root = undefined;
    restore?.();
    restore = undefined;

    const desktop = await mountBanner({
      tcw: fakeRegistrySdk("incomplete").client,
      canOpenSetupLink: () => false,
    });
    expect(desktop.banners()).toHaveLength(0);
  });
});

describe("RegistryStatusBanner interactions and account switching", () => {
  test("repair CTA completes, shows transient confirmation, then hides", async () => {
    const sdk = fakeRegistrySdk("incomplete", "repaired");
    const view = await mountBanner({
      tcw: sdk.client,
      repair: (client) => repairStorageSettings(client, "https://tinycloud.one", async () => {}),
      repairedStatusMs: 20,
    });
    expect(view.repairBanner()).not.toBeNull();
    await view.clickButton(REPAIR_STORAGE_BANNER_COPY.action);
    expect(view.banners()).toHaveLength(0);
    expect(view.text()).toBe(REPAIR_STORAGE_BANNER_COPY.repaired);
    await act(async () => { await new Promise((done) => setTimeout(done, 40)); });
    expect(view.text()).toBe("");
  });

  test("repair CTA shows retry on failure and keeps card on needs-one", async () => {
    const answers: RegistryRepairOutcome[] = ["unavailable", "needs-one", "repaired"];
    const opened: string[] = [];
    const view = await mountBanner({
      tcw: fakeRegistrySdk("incomplete").client,
      repair: async () => {
        const next = answers.shift()!;
        if (next === "needs-one") opened.push("https://chat.tinycloud.xyz");
        return next;
      },
    });
    await view.clickButton(REPAIR_STORAGE_BANNER_COPY.action);
    expect(view.banners()).toHaveLength(1);
    expect(view.text()).toContain(REPAIR_STORAGE_BANNER_COPY.failed);
    expect(view.button()?.textContent).toBe(REPAIR_STORAGE_BANNER_COPY.retry);

    await view.clickButton(REPAIR_STORAGE_BANNER_COPY.retry);
    expect(opened).toEqual(["https://chat.tinycloud.xyz"]);
    expect(view.banners()).toHaveLength(1);
    expect(view.text()).not.toContain(REPAIR_STORAGE_BANNER_COPY.failed);
    expect(view.button()?.textContent).toBe(REPAIR_STORAGE_BANNER_COPY.action);

    await view.clickButton(REPAIR_STORAGE_BANNER_COPY.action);
    expect(view.banners()).toHaveLength(0);
    expect(view.text()).toBe(REPAIR_STORAGE_BANNER_COPY.repaired);
  });

  test("finish-setup CTA navigates with card state and hides once publish marks account dismissed", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const sdk = fakeRegistrySdk("absent", "absent", "published");
    const dismissed = memoryDismissedStore();
    const view = await mountBanner({ tcw: sdk.client, dismissed });

    expect(view.finishSetupBanner()).not.toBeNull();
    await view.clickButton(FINISH_SETUP_BANNER_COPY.action);
    expect(currentSearch).toBe(FINISH_SETUP_INTENT_SEARCH);
    expect(currentRouterState).toEqual(FINISH_SETUP_CARD_STATE);
    expect(view.finishSetupBanner()).not.toBeNull();

    // Another account publishing does not dismiss this account's banner.
    const other = fakeRegistrySdk("absent", "absent", "published", "did:pkh:eip155:1:0x00000000000000000000000000000000000b0b01");
    await act(async () => { await publishRegistryRecord(other.client, "https://tinycloud.one", async () => {}, dismissed); });
    expect(view.finishSetupBanner()).not.toBeNull();

    // This account publishing immediately hides the banner.
    await act(async () => { await publishRegistryRecord(sdk.client, "https://tinycloud.one", async () => {}, dismissed); });
    expect(view.banners()).toHaveLength(0);
    expect(view.text()).toBe("");
  });

  test("switching accounts transitions cleanly between repair, finish-setup, and hidden without stale leaks", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const late = deferred<"repair" | "finish-setup" | "none">();
    const incompleteAccount = fakeRegistrySdk("incomplete", "repaired", "published", "did:pkh:eip155:1:0x00000000000000000000000000000000000aaaa1");
    const absentAccount = fakeRegistrySdk("absent", "absent", "published", "did:pkh:eip155:1:0x00000000000000000000000000000000000bbbb2");
    const completeAccount = fakeRegistrySdk("complete", "already-complete", "already-current", "did:pkh:eip155:1:0x00000000000000000000000000000000000cccc3");
    const dismissed = memoryDismissedStore();
    const resolve = (client: RegistryStatusClient | null) =>
      client === incompleteAccount.client
        ? late.promise
        : resolveRegistryStatusBanner(client, { canOpenSetupLink: () => true, dismissed });

    const view = await mountBanner({ tcw: incompleteAccount.client, dismissed, resolve });
    await view.render({ tcw: absentAccount.client, resolve });
    // Late resolution for previous account must not overwrite current account's banner.
    await act(async () => late.resolve("repair"));
    expect(view.banners()).toHaveLength(1);
    expect(view.finishSetupBanner()).not.toBeNull();
    expect(view.repairBanner()).toBeNull();

    await view.render({ tcw: completeAccount.client, resolve });
    expect(view.banners()).toHaveLength(0);
  });
});

describe("shell FinishSetupLinkHost and feed RegistryStatusBanner cohesion", () => {
  const plainPage: RegistryPublishEnv = {
    location: { origin: "https://tinycloud.one", pathname: "/chat/feed", search: "", hash: "" },
    history: { state: null, replaceState: () => undefined },
  };

  test("feed suppresses finish-setup banner while shell FinishSetupNotice is open, surfaces it on Cancel, and stays hidden on Publish", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    restore = installDom();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    const dismissed = memoryDismissedStore();
    const pending = createSetupPendingStore(dismissed, () => true);
    const sdk = fakeRegistrySdk("absent", "absent", "published");
    const resolve = (client: RegistryStatusClient | null) =>
      resolveRegistryStatusBanner(client, { canOpenSetupLink: () => true, dismissed });

    pending.request(sdk.client);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/chat/feed"]}>
          <FinishSetupLinkHost tcw={sdk.client} ready searchKey="" env={plainPage} dismissed={dismissed} pending={pending} />
          <RegistryStatusBanner tcw={sdk.client} resolve={resolve} dismissed={dismissed} pending={pending} />
        </MemoryRouter>,
      );
    });

    // Shell dialog is open, so the feed banner does not duplicate the same prompt underneath.
    expect(container.querySelectorAll('[data-testid="finish-setup-notice"]')).toHaveLength(1);
    expect(container.querySelectorAll(BANNER_SELECTOR)).toHaveLength(0);

    // Cancelling the dialog closes the modal and leaves the feed banner available.
    const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent === FINISH_SETUP_NOTICE_COPY.cancel)!;
    await act(async () => { cancel.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(container.querySelectorAll('[data-testid="finish-setup-notice"]')).toHaveLength(0);
    expect(container.querySelectorAll(BANNER_SELECTOR)).toHaveLength(1);
    expect(container.querySelector('[data-testid="finish-setup-banner"]')).not.toBeNull();

    // Publishing hides both shell notice and feed banner.
    await act(async () => { await publishRegistryRecord(sdk.client, "https://tinycloud.one", async () => {}, dismissed); });
    expect(container.querySelectorAll('[data-testid="finish-setup-notice"]')).toHaveLength(0);
    expect(container.querySelectorAll(BANNER_SELECTOR)).toHaveLength(0);
  });

  test("repair banner is never suppressed by shell setupPending state", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const dismissed = memoryDismissedStore();
    const pending = createSetupPendingStore(dismissed, () => true);
    const sdk = fakeRegistrySdk("incomplete");
    pending.request(sdk.client);

    const view = await mountBanner({ tcw: sdk.client, dismissed, pending });
    expect(view.banners()).toHaveLength(1);
    expect(view.repairBanner()).not.toBeNull();
    expect(view.finishSetupBanner()).toBeNull();
  });
});
