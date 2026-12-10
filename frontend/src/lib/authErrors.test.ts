import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  authErrorMessage, BROWSER_UPDATE_MESSAGE, errorLinkFor, isSignInCancelled,
  NODE_GUIDE_LINK, NODE_NOT_FOUND_MESSAGE, NODE_UNREACHABLE_MESSAGE,
  REGISTRY_UNAVAILABLE_MESSAGE, SIGN_IN_FAILED_MESSAGE,
  UserFacingError, WEBVIEW_UPDATE_LINK, WEBVIEW_UPDATE_MESSAGE,
} from "./authErrors";

test("the raw Node-crypto error from an old Android WebView becomes an update message and a link", () => {
  const raw = new TypeError("n.createPrivateKey is not a function");
  const message = authErrorMessage(raw, "android");
  expect(message).toBe(WEBVIEW_UPDATE_MESSAGE);
  expect(message).not.toContain("createPrivateKey");
  expect(errorLinkFor(message)).toEqual(WEBVIEW_UPDATE_LINK);
  expect(WEBVIEW_UPDATE_LINK.href).toStartWith("https://play.google.com/store/apps/details?id=com.google.android.webview");
});

test("a WebCrypto Ed25519 failure is recognised through its cause chain", () => {
  const wrapped = new Error("sign-in failed", { cause: new DOMException("Unrecognized name.", "NotSupportedError") });
  expect(authErrorMessage(wrapped, "android")).toBe(WEBVIEW_UPDATE_MESSAGE);
  const ed = new Error("sign-in failed", { cause: new Error("Algorithm: Ed25519 unsupported") });
  expect(authErrorMessage(ed, "android")).toBe(WEBVIEW_UPDATE_MESSAGE);
});

test("off Android the same failure never mentions the Android WebView", () => {
  const raw = new TypeError("n.createPrivateKey is not a function");
  expect(authErrorMessage(raw, "ios")).toBe(BROWSER_UPDATE_MESSAGE);
  expect(authErrorMessage(raw, "web")).toBe(BROWSER_UPDATE_MESSAGE);
  expect(errorLinkFor(BROWSER_UPDATE_MESSAGE)).toBeNull();
});

test("an unknown error is never shown raw", () => {
  expect(SIGN_IN_FAILED_MESSAGE).toBe("Couldn't sign in. Try again.");
  expect(authErrorMessage(new Error("HTTP 500 at https://internal/x"), "android")).toBe(SIGN_IN_FAILED_MESSAGE);
  expect(authErrorMessage({ code: "TIMEOUT", message: "timeout" }, "web")).toBe(SIGN_IN_FAILED_MESSAGE);
  expect(authErrorMessage("boom", "web")).toBe(SIGN_IN_FAILED_MESSAGE);
});

test("a message written for the user passes through", () => {
  expect(authErrorMessage(new UserFacingError("Sign-in took too long. Please try again."), "web"))
    .toBe("Sign-in took too long. Please try again.");
});

test("OpenKey's closed sheet is a cancel, not an error", () => {
  expect(isSignInCancelled({ code: "USER_CANCELLED", message: "Request closed" })).toBe(true);
  expect(isSignInCancelled(new UserFacingError("Sign-in was cancelled.", { cause: { code: "USER_CANCELLED" } }))).toBe(true);
  expect(isSignInCancelled({ code: "TIMEOUT", message: "x" })).toBe(false);
  expect(isSignInCancelled(new Error("USER_CANCELLED"))).toBe(false);
  expect(isSignInCancelled(null)).toBe(false);
});

const app = readFileSync(join(import.meta.dir, "..", "App.tsx"), "utf8");

test("sign-in returns quietly to signed-out on cancel and shows no raw message otherwise", () => {
  const signIn = app.slice(app.indexOf("const signIn = useCallback"), app.indexOf("const signOut = useCallback"));
  expect(signIn).toMatch(/if \(isSignInCancelled\(caught\)\) \{\s+setError\(null\);\s+setState\("unauthenticated"\);\s+return;\s+\}/);
  expect(signIn).toContain("setError(describeAuthFailure(caught))");
  expect(app).not.toMatch(/setError\(errorMessage\(caught\)\)/);
});


test("personal node and location registry errors become actionable user copy", () => {
  const unreachableByName = Object.assign(new Error("raw node down"), { name: "NodeUnreachableError" });
  expect(authErrorMessage(unreachableByName, "web")).toBe(NODE_UNREACHABLE_MESSAGE);
  expect(errorLinkFor(NODE_UNREACHABLE_MESSAGE)).toEqual(NODE_GUIDE_LINK);

  const unreachableByCause = new Error("sign-in failed", {
    cause: Object.assign(new Error("timeout"), { code: "NODE_NOT_RESPONDING" }),
  });
  expect(authErrorMessage(unreachableByCause, "web")).toBe(NODE_UNREACHABLE_MESSAGE);

  const notFound = Object.assign(new Error("missing"), { code: "node_not_found" });
  expect(authErrorMessage(notFound, "web")).toBe(NODE_NOT_FOUND_MESSAGE);
  expect(errorLinkFor(NODE_NOT_FOUND_MESSAGE)).toEqual(NODE_GUIDE_LINK);

  const registryDown = Object.assign(new Error("registry 503"), { name: "RegistryUnavailableError" });
  expect(authErrorMessage(registryDown, "web")).toBe(REGISTRY_UNAVAILABLE_MESSAGE);
  expect(errorLinkFor(REGISTRY_UNAVAILABLE_MESSAGE)).toBeNull();
});

test("the document title is TinyCloud One", () => {
  expect(readFileSync(join(import.meta.dir, "..", "..", "index.html"), "utf8")).toContain("<title>TinyCloud One</title>");
});
