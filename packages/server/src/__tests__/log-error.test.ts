import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { redactedErrorMessage } from "../log-error";

const address = `0x${"a1B2".repeat(10)}`;
const jwt = "ewogImFsZyI6Im5vbmUifQ.eyJzdWIiOiIxMjMifQ.sampleSig";

test.each([
  ["mixed-case account", `account ${address.toUpperCase()}`, [address.toUpperCase()]],
  ["bare account", `account ${address.slice(2)}`, [address.slice(2)]],
  ["encoded DID", `owner_did%3Apkh%3Aeip155%3A1%3A${address}`, ["did:", address]],
  ["DID in an identifier", "owner_did:web:sample.example", ["did:web", "sample.example"]],
  ["DID and path", "owners/did:key:zSampleKey/info/rec.1", ["zSampleKey", "rec.1"]],
  ["email", "contact o'neil+test@example.test", ["o'neil", "example.test"]],
  ["mail link", "mailto:demo@example.test?subject=sample-topic", ["demo", "sample-topic"]],
  ["quoted Bearer", 'Authorization: Bearer "sample-token"', ["sample-token"]],
  ["Bearer with colon", "bearer:sample-token", ["sample-token"]],
  ["Basic", "Authorization: Basic dGVzdDpzYW1wbGU=", ["dGVzdDpzYW1wbGU="]],
  ["quoted Basic with colon", "basic: 'demo:sample'", ["demo:sample"]],
  ["JWT in an identifier", `jwt_${jwt}`, jwt.split(".")],
  ["JWT header and claims", `proof ${jwt.slice(0, jwt.lastIndexOf("."))}`, jwt.split(".").slice(0, 2)],
  ["absolute URL", "https://demo:sample-pass@example.test/path?q=sample-query#sample-fragment", ["demo", "sample-pass", "sample-query", "sample-fragment"]],
  ["URL fragment", "https://demo:sample-pass@example.test#sample-fragment", ["sample-pass", "sample-fragment"]],
  ["relative URL", "GET api/v1/items?q[]=sample-query#sample-fragment", ["sample-query", "sample-fragment"]],
  ["storage path", `Webhooks/pending/demo/${address}/mtg.123/part`, [address, "mtg.123", "part"]],
  ["bare account path", `store/${address.slice(2)}/rec_123`, [address.slice(2), "rec_123"]],
  ["recording path", "transcriber/recordings/rec_123/timeline", ["rec_123"]],
  ["meeting path", "GET https://example.test/v1/meetings/mtg.123/transcript", ["mtg.123"]],
  ["long mixed key", "invalid DEMO_TOKEN_999888777", ["DEMO_TOKEN_999888777"]],
] as const)("filters %s", (_label, message, omitted) => {
  const line = redactedErrorMessage(new Error(message));
  for (const text of omitted) expect(line).not.toContain(text);
});

test.each([
  ["letters only", "G"],
  ["hyphen", "-"],
  ["underscore", "_"],
])("filters digit-free routing tokens with %s", (_label, character) => {
  const token = `AbcDef${character}${"GhIjKlM".repeat(5)}x`;
  const url = "https://example.test/api/connectors/webhooks/sample";
  const line = redactedErrorMessage(new Error(`webhooks/tokens/${token} ${url}/${token}`));
  expect(line).toBe(`Error: webhooks/tokens/<redacted> ${url}/<redacted>`);
});

test("filters 20,000 generated routing tokens", () => {
  for (let i = 0; i < 20_000; i++) {
    const token = randomBytes(32).toString("base64url");
    const line = redactedErrorMessage(new Error(`webhooks/tokens/${token}`));
    expect(line).toBe("Error: webhooks/tokens/<redacted>");
  }
});

test.each(["key:", "[", "{", ","])("filters recording and meeting paths after %s", prefix => {
  const line = redactedErrorMessage(`${prefix}recordings/sample/timeline ${prefix}meetings/example/transcript`);
  expect(line).toBe(`${prefix}recordings/<meeting>/timeline ${prefix}meetings/<meeting>/transcript`);
});

test("keeps ordinary names and unrelated paths readable", () => {
  const diagnostic = [
    "SampleX".repeat(6), `${"SampleX".repeat(6)}xy`,
    `${"EXAMPLE_".repeat(5)}VAR`, `${"sample_".repeat(6)}x`,
    "myrecordings/x mymeetings/y",
  ].join(" ");
  expect(redactedErrorMessage(diagnostic)).toBe(diagnostic);
});

test.each([
  ["message", { message: `${"ok ".repeat(662)}${address}` }],
  ["name", { name: `${"ok ".repeat(662)}${address}` }],
  ["code", { code: `${"ok ".repeat(662)}${address}` }],
  ["stack", { stack: `Error: example\n    at ${"ok ".repeat(655)}${address}` }],
  ["thrown text", `${"ok ".repeat(662)}${address}`],
] as const)("bounds %s before formatting", (_label, value) => {
  const line = redactedErrorMessage(value, { stack: true, maxLength: 4_000 });
  expect(line).toContain("ok ok");
  expect(line).not.toContain(address.slice(0, 10));
  expect(line).not.toContain("<address>");
  expect(line.length).toBeLessThan(2_020);
});

test.each([
  ["encoded text", "%".repeat(10_000) + "3".repeat(20_000)],
  ["plus separators", "a+".repeat(30_000)],
  ["path separators", "a/".repeat(30_000)],
  ["email-like text", "a".repeat(30_000) + "@b"],
] as const)("formats long %s within 5 ms", (_label, message) => {
  const error = new Error(message);
  const start = performance.now();
  redactedErrorMessage(error);
  expect(performance.now() - start).toBeLessThan(5);
});

test.each([
  ["names and codes", { name: "BackendStorageLaneTimeout", code: "storage_quota_exceeded", message: "timed out" }, "BackendStorageLaneTimeout [storage_quota_exceeded]: timed out"],
  ["environment names", new Error("REQUEST_ID_FIRST_PARTY_ORIGINS is invalid"), "REQUEST_ID_FIRST_PARTY_ORIGINS is invalid"],
  ["identifier styles", "GoogleOAuthTokenError calendar-autojoin-connection CONFIGURATION_REQUIRED", "GoogleOAuthTokenError calendar-autojoin-connection CONFIGURATION_REQUIRED"],
  ["stack frame", { stack: "Error: example\n    at parseRequestIdFirstPartyOrigins (/app/services/calendar-autojoin-connection.ts:451:15)" }, "at parseRequestIdFirstPartyOrigins (/app/services/calendar-autojoin-connection.ts:451:15)"],
  ["first aggregate entry", new AggregateError([Object.assign(new Error("connect refused"), { code: "unavailable_retryable" }), new Error("second entry")]), "[unavailable_retryable]: connect refused"],
] as const)("keeps %s readable", (_label, value, diagnostic) => {
  const line = redactedErrorMessage(value, { stack: true });
  expect(line).toContain(diagnostic);
  expect(line).not.toContain("second entry");
});

const unavailable = () => { throw new Error("unavailable"); };
const fn = Object.assign(() => "sample body", { toString: unavailable });

test.each([
  ["function", () => "sample body", "Thrown function"],
  ["function with custom conversion", fn, "Thrown function"],
  ["name getter", { get name() { return unavailable(); }, message: "example reason" }, "example reason"],
  ["message getter", { name: "SampleError", code: "EAGAIN", get message() { return unavailable(); } }, "SampleError [EAGAIN]"],
  ["status getter", { name: "SampleError", message: "example reason", get status() { return unavailable(); }, statusCode: 503 }, "SampleError [HTTP 503]: example reason"],
  ["response getter", { message: "example reason", response: { get status() { return unavailable(); } }, meta: { status: 500 } }, "[HTTP 500]: example reason"],
  ["cause getter", { name: "SampleError", message: "example reason", get cause() { return unavailable(); } }, "SampleError: example reason"],
  ["object with custom conversion", { toString: unavailable, message: "example reason" }, "example reason"],
  ["proxy", new Proxy({ message: "example reason" }, { getPrototypeOf: unavailable }), "example reason"],
  ["revoked proxy", (() => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; })(), "Thrown object"],
  ["null", null, "null"],
] as const)("formats %s", (_label, value, diagnostic) => {
  expect(redactedErrorMessage(value)).toContain(diagnostic);
});

test("formats metadata and separators as one line", () => {
  const line = redactedErrorMessage({ code: "DEMO_TOKEN_123456789", name: "DEMO_LABEL_987654321", message: "status=503\0code=demo\x07reason=sample\u2028retry" });
  expect(line).not.toMatch(/[\p{Cc}\u2028\u2029=]/u);
  expect(line).not.toContain("DEMO_");
  expect(line).toContain("status:503 code:demo reason:sample retry");
  expect(redactedErrorMessage("example", { maxLength: -1 })).toBe("");
});
