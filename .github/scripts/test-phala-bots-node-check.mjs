// Tests for checkNodeFit in phala-bots-node-check.mjs. No network: node --test .github/scripts/test-phala-bots-node-check.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkNodeFit } from "./phala-bots-node-check.mjs";

const OS = "dstack-0.5.12";
const HASH = "8db40cb23008d6213668b5816702d100b37b859a8a5bfd18d938ae3a1b3715bd";
const SAME = "aa".repeat(32);
const OTHER = "bb".repeat(32);

const image = (name, isDev = false, hash = HASH) => ({ name, is_dev: isDev, version: [0, 5, 12], os_image_hash: hash });
const node = over => ({
  teepod_id: 15,
  name: "prod15",
  listed: false,
  resource_score: 1,
  remaining_vcpu: 192,
  remaining_memory: 1_000_000,
  remaining_cvm_slots: 98,
  images: [image(OS), image("dstack-dev-0.5.12", true)],
  kms_list: ["kms_shared"],
  ...over,
});
const kmsList = [
  { id: "kms_shared", slug: "phala-prod3" },
  { id: "kms_own", slug: "phala-prod14" },
];
const base = over => ({
  nodeName: "prod15",
  nodes: [node(), node({ teepod_id: 14, name: "prod14", kms_list: ["kms_own"] })],
  kmsList,
  osImage: OS,
  osImageHash: HASH,
  sourcePubkey: SAME,
  nodePubkeys: { kms_shared: SAME, kms_own: null },
  ...over,
});

test("a node on the same key service, with the pinned OS and a free slot, fits", () => {
  assert.deepEqual(checkNodeFit(base()), { ok: true, teepodId: 15, node: "prod15", kms: "phala-prod3" });
});

test("the node name matches without regard to case", () => {
  assert.equal(checkNodeFit(base({ nodeName: "PROD15" })).ok, true);
});

test("a node whose key service gives this app other keys is refused", () => {
  const fit = checkNodeFit(base({ nodeName: "prod14" }));
  assert.equal(fit.ok, false);
  assert.match(fit.reason, /prod14 takes its keys from phala-prod14/);
});

test("a key service that answers with a different key is refused", () => {
  const fit = checkNodeFit(base({ nodePubkeys: { kms_shared: OTHER } }));
  assert.equal(fit.ok, false);
  assert.match(fit.reason, /other keys/);
});

test("a missing source key is refused, even when the node's key is also missing", () => {
  const fit = checkNodeFit(base({ sourcePubkey: null, nodePubkeys: { kms_shared: null } }));
  assert.equal(fit.ok, false);
});

test("a node without the production OS image is refused, and a dev image does not count", () => {
  const fit = checkNodeFit(base({ nodes: [node({ images: [image("dstack-dev-0.5.12", true), image("dstack-0.6.6")] })] }));
  assert.equal(fit.ok, false);
  assert.match(fit.reason, /does not offer the production OS image dstack-0\.5\.12\. It offers: dstack-0\.6\.6/);
});

test("the pinned OS image with another hash is refused", () => {
  const fit = checkNodeFit(base({ nodes: [node({ images: [image(OS, false, "cc".repeat(32))] })] }));
  assert.equal(fit.ok, false);
  assert.match(fit.reason, /with hash/);
});

test("a node with no free slot is refused", () => {
  assert.equal(checkNodeFit(base({ nodes: [node({ remaining_cvm_slots: 0 })] })).ok, false);
});

test("an unknown node is refused with the offered names", () => {
  const fit = checkNodeFit(base({ nodeName: "prod99" }));
  assert.equal(fit.ok, false);
  assert.match(fit.reason, /Offered: prod14, prod15/);
});

test("an ambiguous node name is refused", () => {
  const fit = checkNodeFit(base({ nodes: [node(), node({ teepod_id: 16 })] }));
  assert.equal(fit.ok, false);
  assert.match(fit.reason, /matches 2 nodes/);
});
