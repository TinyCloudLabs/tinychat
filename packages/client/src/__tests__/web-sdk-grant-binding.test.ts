import { expect, test } from "bun:test";
import { exposeGrantVerifier } from "../../scripts/fix-web-wasm-init.mjs";

// The two JS wrappers have the same ABI in the pinned ESM and CommonJS builds.
const glue = "F.validatePersistedSession=function(A){try{S.validatePersistedSession(i,n(A))}finally{release()}}";
const adapter = "validatePersistedSession(A){return web_dist.tinycloud.validatePersistedSession(A)}";
const original = glue + ";class Browser{" + adapter + "}";

test("the browser backport adds only the grant forwarding methods and is idempotent", () => {
  const result = exposeGrantVerifier(original);
  const grant = (text: string) => text.replaceAll("validatePersistedSession", "validateSessionGrant");
  expect(result).toBe(glue + "," + grant(glue) + ";class Browser{" + adapter + grant(adapter) + "}");
  expect(exposeGrantVerifier(result)).toBe(result);
});

test("unknown, duplicate or partial bindings fail the install", () => {
  for (const input of [glue, adapter, original + glue, original + adapter, original + "F.validateSessionGrant="]) {
    expect(() => exposeGrantVerifier(input)).toThrow();
  }
});
