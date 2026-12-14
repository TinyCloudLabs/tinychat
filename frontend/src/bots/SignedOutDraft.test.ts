import { afterEach, expect, test } from "bun:test";

import { installDom } from "@/test/dom";
import { readSignedOutTrustBotDraft, saveSignedOutTrustBotDraft, takeSignedOutTrustBotDraft } from "./signedOutDraft";

let restore: (() => void) | undefined;

afterEach(() => {
  window.sessionStorage?.clear();
  restore?.();
  restore = undefined;
});

test("saveSignedOutTrustBotDraft persists and takeSignedOutTrustBotDraft consumes once", () => {
  restore = installDom();
  saveSignedOutTrustBotDraft("Summarize my evening feed");
  expect(readSignedOutTrustBotDraft()).toBe("Summarize my evening feed");

  expect(takeSignedOutTrustBotDraft()).toBe("Summarize my evening feed");
  expect(readSignedOutTrustBotDraft()).toBe("");
  expect(takeSignedOutTrustBotDraft()).toBeNull();
});

test("blank drafts clear storage instead of keeping whitespace", () => {
  restore = installDom();
  saveSignedOutTrustBotDraft("hello");
  saveSignedOutTrustBotDraft("   ");
  expect(readSignedOutTrustBotDraft()).toBe("");
  expect(takeSignedOutTrustBotDraft()).toBeNull();
});
