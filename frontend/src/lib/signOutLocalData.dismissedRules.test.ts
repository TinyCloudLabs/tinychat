import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom } from "@/test/dom";
import { DISMISSED_RULES_KEY } from "../feed/ruleDismissedStore";
import { clearSignedOutAccountStorage, type SignOutScope } from "./signOutLocalData";

let restore: () => void;
beforeEach(() => { restore = installDom(); });
afterEach(() => { restore(); });

for (const scope of ["everything", "credentials"] as SignOutScope[]) {
  test(`sign-out (${scope}) removes the dismissed rule suggestions and leaves unrelated keys`, () => {
    window.localStorage.setItem(DISMISSED_RULES_KEY, JSON.stringify(["agent-one|review|tinychat"]));
    window.localStorage.setItem("tinychat:feed-decide:v1", "1");
    window.localStorage.setItem("unrelated", "keep");
    clearSignedOutAccountStorage(scope, { space: "space-1", did: "did:pkh:eip155:1:0xabc", address: "0xabc" });
    expect(window.localStorage.getItem(DISMISSED_RULES_KEY)).toBeNull();
    expect(window.localStorage.getItem("tinychat:feed-decide:v1")).toBe("1");
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
  });
}

test("a sign-out that names no account still removes the dismissed rule suggestions", () => {
  window.localStorage.setItem(DISMISSED_RULES_KEY, "[]");
  clearSignedOutAccountStorage("everything", { space: null, did: null, address: null });
  expect(window.localStorage.getItem(DISMISSED_RULES_KEY)).toBeNull();
});
