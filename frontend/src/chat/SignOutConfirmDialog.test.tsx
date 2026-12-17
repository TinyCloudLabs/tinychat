import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import type { SignOutConfirmDialogProps } from "./SignOutConfirmDialog";

const actualAlert = { ...(await import("@/components/ui/alert-dialog")) };
afterAll(() => { mock.module("@/components/ui/alert-dialog", () => actualAlert); });
mock.module("@/components/ui/alert-dialog", () => ({
  ...actualAlert,
  AlertDialog: (props: { open: boolean; children?: ReactNode }) => (props.open ? <div role="alertdialog">{props.children}</div> : null),
  AlertDialogContent: (props: { children?: ReactNode; "data-testid"?: string }) => (
    <div data-testid={props["data-testid"]}>{props.children}</div>
  ),
  AlertDialogHeader: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  AlertDialogTitle: (props: { children?: ReactNode }) => <h2>{props.children}</h2>,
  AlertDialogDescription: (props: { children?: ReactNode }) => <p>{props.children}</p>,
}));

const { SignOutConfirmDialog } = await import("./SignOutConfirmDialog");

const roots = new Set<Root>();
let cleanDom: (() => void) | undefined;

async function cleanupRendered() {
  for (const root of roots) {
    await act(async () => root.unmount());
  }
  roots.clear();
  cleanDom?.();
  cleanDom = undefined;
}

afterEach(cleanupRendered);

async function renderDialog(overrides: Partial<SignOutConfirmDialogProps> = {}) {
  await cleanupRendered();
  cleanDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);

  const props: SignOutConfirmDialogProps = {
    open: true,
    inventory: { feedAnswers: 0, postDrafts: 0, voiceRecordings: 0, heldTranscripts: 0, total: 0 },
    loading: false,
    online: true,
    sending: false,
    sendStatus: null,
    onSendFirst: () => {},
    onConfirmSignOut: () => {},
    onCancel: () => {},
    ...overrides,
  };

  await act(async () => {
    root.render(<SignOutConfirmDialog {...props} />);
  });
  return host;
}

describe("SignOutConfirmDialog", () => {
  test("shows simple device-copy confirmation when zero unsent items exist", async () => {
    await renderDialog();
    const dialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("Sign out?");
    expect(dialog!.textContent).toContain("This removes this device's copy of your Feed, chats and notes. They stay in your account.");
    const labels = [...dialog!.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).toEqual(["Sign out", "Cancel"]);
  });

  test("shows itemized count and Send first when online with unsent items", async () => {
    let sentFirst = 0;
    let confirmed = 0;
    await renderDialog({
      online: true,
      inventory: { feedAnswers: 1, postDrafts: 1, voiceRecordings: 2, heldTranscripts: 0, total: 4 },
      onSendFirst: () => { sentFirst += 1; },
      onConfirmSignOut: () => { confirmed += 1; },
    });
    const dialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]')!;
    expect(dialog.textContent).toContain("You have 4 unsent items");
    expect(dialog.textContent).toContain("1 unsent Feed answer, 1 post draft and 2 voice recordings");
    const buttons = [...dialog.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Send first", "Sign out anyway", "Cancel"]);

    await act(async () => { buttons[0]!.click(); });
    await act(async () => { buttons[1]!.click(); });
    expect(sentFirst).toBe(1);
    expect(confirmed).toBe(1);
  });

  test("hides Send first when offline and fires cancel cleanly", async () => {
    let cancelled = 0;
    await renderDialog({
      online: false,
      inventory: { feedAnswers: 2, postDrafts: 0, voiceRecordings: 0, heldTranscripts: 0, total: 2 },
      onCancel: () => { cancelled += 1; },
    });
    const dialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]')!;
    const buttons = [...dialog.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Sign out anyway", "Cancel"]);
    await act(async () => { buttons[1]!.click(); });
    expect(cancelled).toBe(1);
  });

  test("hides Send first when only unsendable post drafts exist and names transcripts & voice recordings cleanly", async () => {
    await renderDialog({
      online: true,
      inventory: { feedAnswers: 0, postDrafts: 1, voiceRecordings: 0, heldTranscripts: 1, total: 2 },
    });
    const dialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]')!;
    expect(dialog.textContent).toContain("Waiting on this device: 1 post draft and 1 unsaved transcript.");
    expect(dialog.textContent).toContain("Signing out removes unsent answers, drafts, voice recordings, and transcripts on this device.");
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Send first", "Sign out anyway", "Cancel"]);

    await renderDialog({
      online: true,
      inventory: { feedAnswers: 0, postDrafts: 2, voiceRecordings: 0, heldTranscripts: 0, total: 2 },
    });
    const dialogs = [...document.body.querySelectorAll('[data-testid="sign-out-confirm-dialog"]')];
    const draftsOnly = dialogs[dialogs.length - 1]!;
    expect([...draftsOnly.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sign out anyway", "Cancel"]);
  });

  test("shows indeterminate warning for both zero and non-zero totals and renders sendStatus", async () => {
    await renderDialog({
      inventory: { feedAnswers: 0, postDrafts: 0, voiceRecordings: 0, heldTranscripts: 0, total: 0, indeterminate: true },
      sendStatus: "Couldn't confirm whether everything sent. Try again, or sign out anyway.",
    });
    const zeroDialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]')!;
    expect(zeroDialog.textContent).toContain("Sign out?");
    expect(zeroDialog.textContent).toContain("Couldn't finish checking this device for unsent items.");
    expect(zeroDialog.querySelector('[role="status"]')?.textContent).toBe("Couldn't confirm whether everything sent. Try again, or sign out anyway.");
    expect([...zeroDialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sign out anyway", "Cancel"]);

    await renderDialog({
      inventory: { feedAnswers: 1, postDrafts: 0, voiceRecordings: 0, heldTranscripts: 0, total: 1, indeterminate: true },
    });
    const dialogs = [...document.body.querySelectorAll('[data-testid="sign-out-confirm-dialog"]')];
    const combinedDialog = dialogs[dialogs.length - 1]!;
    expect(combinedDialog.textContent).toContain("Waiting on this device: 1 unsent Feed answer. Some other local items couldn't be checked.");
  });

  test("hides Send first when inventory only has non-sendable Feed answer notices", async () => {
    await renderDialog({
      online: true,
      inventory: { feedAnswers: 2, sendableFeedAnswers: 0, postDrafts: 0, voiceRecordings: 0, heldTranscripts: 0, total: 2 },
    });
    const dialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]')!;
    expect(dialog.textContent).toContain("You have 2 unsent items");
    expect(dialog.textContent).toContain("2 unsent Feed answers");
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sign out anyway", "Cancel"]);
  });

  test("does not flash Checking unsent work while sending is true during post-drain refresh", async () => {
    await renderDialog({
      online: true,
      loading: true,
      sending: true,
      inventory: { feedAnswers: 1, sendableFeedAnswers: 1, postDrafts: 0, voiceRecordings: 0, heldTranscripts: 0, total: 1 },
    });
    const sendingDialog = document.body.querySelector('[data-testid="sign-out-confirm-dialog"]')!;
    expect(sendingDialog.textContent).toContain("You have 1 unsent item");
    expect(sendingDialog.textContent).not.toContain("Checking unsent work");
    expect(sendingDialog.textContent).not.toContain("Checking this device for unsent Feed answers");
    const sendingButtons = [...sendingDialog.querySelectorAll("button")];
    expect(sendingButtons.map((b) => b.textContent)).toEqual(["Sending…", "Sign out anyway", "Cancel"]);
    expect(sendingButtons.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);

    await renderDialog({
      online: true,
      loading: true,
      sending: false,
      inventory: null,
    });
    const dialogs = [...document.body.querySelectorAll('[data-testid="sign-out-confirm-dialog"]')];
    const checkingDialog = dialogs[dialogs.length - 1]!;
    expect(checkingDialog.textContent).toContain("Checking unsent work…");
    expect(checkingDialog.textContent).toContain("Checking this device for unsent Feed answers, drafts, and recordings.");
    expect([...checkingDialog.querySelectorAll("button")].every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});
