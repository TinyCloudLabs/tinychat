// The typed-card payload parse is cached per payload object (Feed performance): the same object gives the same
// result, a refused payload stays refused, and a new object is parsed on its own.
import { expect, test } from "bun:test";
import { parseSitrepCardPayload } from "@tinyboilerplate/core/feed/sitrep";
import { syntheticRecord } from "./sitrep.fixtures";

test("the same payload object returns the identical parse result", () => {
  const payload = { version: 1, record: syntheticRecord("ask") };
  const first = parseSitrepCardPayload(payload);
  expect(first).not.toBeNull();
  expect(parseSitrepCardPayload(payload)).toBe(first);
});

test("a payload the secret guard refuses stays refused on every call", () => {
  const payload = { version: 1, record: { ...syntheticRecord("ask"), body: "Approve at https://openkey.so/a/abcdef123456" } };
  expect(parseSitrepCardPayload(payload)).toBeNull();
  expect(parseSitrepCardPayload(payload)).toBeNull();
});

test("a new payload object is parsed on its own, not served from another object's result", () => {
  const record = syntheticRecord("ask");
  const valid = parseSitrepCardPayload({ version: 1, record });
  const refused = parseSitrepCardPayload({ version: 1, record: { ...record, body: "Approve at https://openkey.so/a/abcdef123456" } });
  expect(valid).not.toBeNull();
  expect(refused).toBeNull();
  expect(parseSitrepCardPayload({ version: 2, record })).toBeNull();
  expect(parseSitrepCardPayload(null)).toBeNull();
});
