import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PwaPrompts } from "@/components/pwa-prompts";
import { PlatformContext } from "@/lib/platform";
import { __resetPwaForTests, __setPwaStateForTests } from "@/lib/pwa";
import { __resetPwaPromptVisibilityForTests } from "@/lib/pwaPromptVisibility";
import { setSignedIn } from "@/lib/signedIn";
import { installDom } from "@/test/dom";
import { installPillHeights } from "@/test/pillHeights";
import { AppNotice } from "./AppNotice";
import { FloatingPill, FloatingPillAction, FloatingPillDismissButton, FloatingPillHost, FloatingPillSecondaryAction } from "./FloatingPill";

let root: Root;
let host: HTMLDivElement;
let restoreDom: () => void;
let heights: ReturnType<typeof installPillHeights>;
/** Heights by the pill's text; a pill that is not listed is hidden. */
let sizes: Record<string, number>;

function reset() {
  __resetPwaForTests();
  __resetPwaPromptVisibilityForTests();
  setSignedIn(false);
}

beforeEach(() => {
  restoreDom = installDom();
  sizes = {};
  heights = installPillHeights((element) => Object.entries(sizes).find(([text]) => element.textContent!.includes(text))?.[1] ?? 0);
  reset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  reset();
  heights.restore();
  restoreDom();
});

async function show(content: ReactNode) {
  await act(async () => root.render(<PlatformContext.Provider value="web">{content}</PlatformContext.Provider>));
  await heights.measure();
}

const room = () => ({
  clearance: document.documentElement.style.getPropertyValue("--tc-prompt-clearance"),
  marked: document.documentElement.hasAttribute("data-floating-pill"),
});
const NO_ROOM = { clearance: "", marked: false };
const hostOf = (text: string) => [...host.children].find((element) => element.textContent!.includes(text)) as HTMLElement;
/** What the pill sits on top of. It never includes the pill itself. */
const below = (text: string) => hostOf(text).style.getPropertyValue("--tc-pills-below");

const pill = (text: string, zIndex: 40 | 50 | 60 = 40) => (
  <FloatingPillHost key={text} clearsContent zIndex={zIndex}><FloatingPill>{text}</FloatingPill></FloatingPillHost>
);

describe("the page makes room for every open pill", () => {
  test("one pill: room while it is up, none while the keyboard hides it or once it closes", async () => {
    await show(<FloatingPillHost><FloatingPill>Offer</FloatingPill></FloatingPillHost>);
    expect(heights.observedCount()).toBe(0);

    sizes = { Offer: 48 };
    await show(pill("Offer"));
    expect(room()).toEqual({ clearance: "calc(48px + 0.875rem)", marked: true });
    expect(below("Offer")).toBe("");

    sizes = {};
    await heights.measure();
    expect(room()).toEqual(NO_ROOM);

    sizes = { Offer: 48 };
    await heights.measure();
    expect(room().marked).toBe(true);
    await show(null);
    expect(room()).toEqual(NO_ROOM);
  });

  test("two pills: their heights add up, and either one can close first", async () => {
    sizes = { Offer: 48, Update: 60 };
    const both = { clearance: "calc(48px + 0.875rem + 60px + 0.875rem)", marked: true };
    for (const [left, height] of [["Offer", 48], ["Update", 60]] as const) {
      await show([pill("Offer"), pill("Update", 50)]);
      expect(room()).toEqual(both);
      await show([pill(left, left === "Offer" ? 40 : 50)]);
      expect(room()).toEqual({ clearance: `calc(${height}px + 0.875rem)`, marked: true });
      expect(below(left)).toBe("");
    }
  });

  test("the higher layer stacks on top, whichever opened first, and a hidden pill takes no room below it", async () => {
    sizes = { Notice: 36, Update: 60 };
    await show([pill("Notice", 60)]);
    await show([pill("Notice", 60), pill("Update", 50)]);
    expect(below("Update")).toBe("");
    expect(below("Notice")).toBe("calc(60px + 0.875rem)");

    sizes = { Notice: 36 };
    await heights.measure();
    expect(below("Notice")).toBe("");
    expect(room().clearance).toBe("calc(36px + 0.875rem)");
  });

  test("two pills on one layer never sit on each other", async () => {
    sizes = { First: 40, Second: 50 };
    await show([pill("First"), pill("Second")]);
    expect(below("First")).toBe("");
    expect(below("Second")).toBe("calc(40px + 0.875rem)");
  });
});

describe("the account notice", () => {
  const TEXT = "That model is not available.";

  test("alone, the page makes room for it, and takes the room back", async () => {
    sizes = { [TEXT]: 38 };
    await show(<AppNotice>{TEXT}</AppNotice>);
    expect(room()).toEqual({ clearance: "calc(38px + 0.875rem)", marked: true });
    expect(below(TEXT)).toBe("");
    await show(null);
    expect(room()).toEqual(NO_ROOM);
  });

  test("with the install prompt it sits above it, and either one can close first", async () => {
    sizes = { [TEXT]: 38, Install: 58 };
    setSignedIn(true);
    __setPwaStateForTests({ canInstall: true });
    await show([<AppNotice key="notice">{TEXT}</AppNotice>, <PwaPrompts key="prompts" />]);
    expect(room().clearance).toBe("calc(58px + 0.875rem + 38px + 0.875rem)");
    expect(below("Install")).toBe("");
    expect(below(TEXT)).toBe("calc(58px + 0.875rem)");

    await show([<PwaPrompts key="prompts" />]);
    expect(room().clearance).toBe("calc(58px + 0.875rem)");

    await show([<AppNotice key="notice">{TEXT}</AppNotice>, <PwaPrompts key="prompts" />]);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Not now"]')!.click());
    expect(room().clearance).toBe("calc(38px + 0.875rem)");
    expect(below(TEXT)).toBe("");
  });

  test("it stays up with the keyboard open, where a prompt hides", async () => {
    setSignedIn(true);
    __setPwaStateForTests({ canInstall: true });
    await show([<AppNotice key="notice">{TEXT}</AppNotice>, <PwaPrompts key="prompts" />]);
    const hidden = "[html[data-keyboard=open]_&]:hidden";
    expect(hostOf("Install").classList.contains(hidden)).toBe(true);
    expect(hostOf(TEXT).classList.contains(hidden)).toBe(false);
    // Inside the visible page, not at the window's edge behind the keyboard.
    expect(hostOf(TEXT).classList.contains("[html[data-keyboard=open]_&]:absolute")).toBe(true);
  });

  test("bad news has no green dot", async () => {
    await show(<AppNotice>{TEXT}</AppNotice>);
    expect(hostOf(TEXT).getAttribute("role")).toBe("status");
    expect(hostOf(TEXT).innerHTML).not.toContain("green");
    expect(hostOf(TEXT).querySelector("span")!.classList.contains("bg-muted-foreground")).toBe(true);
  });
});

test("every pill button's focus ring stands clear of the button", async () => {
  await show(
    <div>
      <FloatingPillAction>Reload</FloatingPillAction>
      <FloatingPillSecondaryAction>No thanks</FloatingPillSecondaryAction>
      <FloatingPillDismissButton label="Later" />
    </div>,
  );
  const buttons = [...host.querySelectorAll("button")];
  expect(buttons).toHaveLength(3);
  for (const button of buttons) {
    expect([...button.classList]).toEqual(expect.arrayContaining([
      "focus-visible:ring-2", "focus-visible:ring-ring", "focus-visible:ring-offset-2", "focus-visible:ring-offset-popover",
    ]));
  }
});
