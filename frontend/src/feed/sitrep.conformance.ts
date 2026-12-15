// Throwaway rehearsal runner. The parent runs this after the portable model is built.
// It reads source only, bundles legacy PURE modules into a temporary directory,
// compares synthetic cases, and removes that directory. No board or watcher IO.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as candidate from "@tinyboilerplate/core/feed/sitrep";
import { FROZEN_SITREP_RECORDS, SITREP_CREATED, SITREP_NOW, SITREP_REASKED } from "./sitrep.fixtures";

export interface OpenKeyOneTapVector {
  name: string;
  url: string;
  valid: boolean;
}

const VALID_ID = "abcdefghijklmnopqrstuvwx23";
const VALID_K = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
const VALID_C = "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const OPENKEY_ONE_TAP_VALID_URL = `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`;
export const OPENKEY_ONE_TAP_ALT_URL = `https://openkey.so/a/${"b".repeat(26)}#v=4&k=${"A".repeat(43)}&c=${VALID_C}`;

export const OPENKEY_ONE_TAP_CONFORMANCE_VECTORS: readonly OpenKeyOneTapVector[] = [
  { name: "valid_one_tap_a", url: OPENKEY_ONE_TAP_VALID_URL, valid: true },
  { name: "valid_one_tap_b", url: OPENKEY_ONE_TAP_ALT_URL, valid: true },
  { name: "path_s", url: `https://openkey.so/s/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "path_c", url: `https://openkey.so/c/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "path_l", url: `https://openkey.so/l/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "path_s_full", url: `https://openkey.so/s/full#v=4&k=${VALID_K}&r=eyJhIjoxfQ`, valid: false },
  { name: "share_tc1", url: "https://share.tinycloud.xyz/x#tc1=secretpayload", valid: false },
  { name: "share_vp", url: "https://share.tinycloud.xyz/x#v=2&p=secretpayload", valid: false },
  { name: "bcl_with_fragment", url: `https://openkey.so/a/bcl_abcdefghijklmnopqrstuv#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "bcl_short", url: "https://openkey.so/a/bcl_x", valid: false },
  { name: "upper_path_A", url: `https://openkey.so/A/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "percent_encoded_a", url: `https://openkey.so/%61/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "double_slash_a", url: `https://openkey.so//a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "upper_host", url: `https://OPENKEY.SO/a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "trailing_dot_host", url: `https://openkey.so./a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "explicit_port_443", url: `https://openkey.so:443/a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "userinfo", url: `https://user@openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "query_x1", url: `https://openkey.so/a/${VALID_ID}?x=1#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "query_biometric", url: `https://openkey.so/a/${VALID_ID}?flow=biometric#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "swapped_fragment_order", url: `https://openkey.so/a/${VALID_ID}#v=4&c=${VALID_C}&k=${VALID_K}`, valid: false },
  { name: "extra_fragment_param", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}&x=1`, valid: false },
  { name: "k_42_chars", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K.slice(0, 42)}&c=${VALID_C}`, valid: false },
  { name: "k_44_chars", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}A&c=${VALID_C}`, valid: false },
  { name: "k_noncanonical_bits", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K.slice(0, 42)}B&c=${VALID_C}`, valid: false },
  { name: "cid_noncanonical_length", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}&c=bafkreiz${"a".repeat(51)}`, valid: false },
  { name: "cid_noncanonical_trail", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}&c=bafkrei${"a".repeat(51)}b`, valid: false },
  { name: "upper_id", url: `https://openkey.so/a/${VALID_ID.toUpperCase()}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
  { name: "percent_encoded_k", url: `https://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K.slice(0, 40)}%41AA&c=${VALID_C}`, valid: false },
  { name: "trailing_whitespace", url: `${OPENKEY_ONE_TAP_VALID_URL} `, valid: false },
  { name: "http_scheme", url: `http://openkey.so/a/${VALID_ID}#v=4&k=${VALID_K}&c=${VALID_C}`, valid: false },
];

const toBase64Url = (value: string) =>
  btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const OPENKEY_SECRET_PROBES = {
  jwt: [
    toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" })),
    toBase64Url(JSON.stringify({ sub: "0000000000" })),
    toBase64Url("synthetic-probe-sig"),
  ].join("."),
  pem: [
    `${"-----"}BEGIN PRIVATE `,
    `KEY${"-----"}\n`,
    "MII",
    "A".repeat(44),
    `\n${"-----"}END PRIVATE KEY${"-----"}`,
  ].join(""),
  sk: ["sk", "ant", "api03", "ab".repeat(12)].join("-"),
  bearer: ["Bearer", "z".repeat(32)].join(" "),
} as const;

export const OPENKEY_ONE_TAP_VALID_RECORD = {
  kind: "approval" as const,
  id: "approval-openkey-onetap-conformance",
  title: "Grant scoped vault access for release",
  body: "Approve the scoped read request in OpenKey.",
  from: "SyntheticAgent",
  links: [],
  createdAt: "2026-12-14T16:00:00Z",
  updatedAt: "2026-12-14T16:00:00Z",
  approvalType: "openkey" as const,
  url: OPENKEY_ONE_TAP_VALID_URL,
  issuedAt: "2026-12-14T16:00:00Z",
  expiresAt: "2026-12-14T18:00:00Z",
  codeExpected: false,
  ownerPinned: true,
  ownerDid: "did:pkh:eip155:1:0x1111111111111111111111111111111111111111",
  permissions: "Read release signing config in vault scope",
  profile: "synthetic-profile",
  scope: "software-factory",
  names: ["RELEASE_SIGNING_CONFIG"],
  grantLifetime: "1h",
  status: "open" as const,
  context: {
    background: "Release verification needs scoped read access to the release signing configuration.",
    whyNow: "A release build is waiting on signing verification.",
    ifNoAnswer: "Release verification stays paused until you approve or decline.",
    known: [],
    related: [],
  },
};

export const OPENKEY_ONE_TAP_RECORD_VECTORS: readonly {
  name: string;
  record: Record<string, unknown>;
  valid: boolean;
}[] = [
  { name: "valid_pinned_one_tap", record: OPENKEY_ONE_TAP_VALID_RECORD, valid: true },
  { name: "code_expected_true", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, codeExpected: true }, valid: false },
  { name: "missing_expires_at", record: (() => { const { expiresAt: _e, ...rest } = OPENKEY_ONE_TAP_VALID_RECORD; return rest; })(), valid: false },
  { name: "expires_over_24h", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, expiresAt: "2026-12-15T16:00:01Z" }, valid: false },
  { name: "expires_before_issued", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, expiresAt: "2026-12-14T15:59:59Z" }, valid: false },
  { name: "missing_owner_pinned", record: (() => { const { ownerPinned: _p, ...rest } = OPENKEY_ONE_TAP_VALID_RECORD; return rest; })(), valid: false },
  { name: "owner_pinned_false", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, ownerPinned: false }, valid: false },
  { name: "missing_owner_did", record: (() => { const { ownerDid: _d, ...rest } = OPENKEY_ONE_TAP_VALID_RECORD; return rest; })(), valid: false },
  { name: "invalid_owner_did", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, ownerDid: "did:example:alice" }, valid: false },
  { name: "unpinned_did_web", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, ownerDid: "did:web:untrusted.example" }, valid: false },
  { name: "non_openkey_go", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, approvalType: "go", approvalKind: "deploy" }, valid: false },
  { name: "non_openkey_secret", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, approvalType: "secret", name: "RELEASE_SIGNING_CONFIG" }, valid: false },
  { name: "retired_delegation_type", record: { ...OPENKEY_ONE_TAP_VALID_RECORD, approvalType: "delegation" }, valid: false },
];

if (import.meta.main) {
const sourceRoot = process.env.SITREP_LEGACY_ROOT;
if (!sourceRoot) throw new Error("SITREP_LEGACY_ROOT must name the authorized read-only legacy checkout");
const legacyRoot = resolve(sourceRoot);
const temporary = mkdtempSync(join(tmpdir(), "tc2208-pure-conformance-"));
const sourceModules = { schema: "schema", board: "board", expiry: "expiry", holds: "holds", deps: "deps", upsert: "upsert", recipients: "recipients", thread: "card-thread", groups: "groups", priority: "priority", rank: "rank", priorityFlag: "priority-flag", links: "links", guard: "guard" };
function comparable(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Map) return { map: [...item.entries()] };
    if (item instanceof Set) return { set: [...item] };
    return item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item;
  });
}
function invoke(module: Record<string, unknown>, name: string, args: unknown[]) {
  const fn = module[name];
  if (typeof fn !== "function") throw new Error(`Missing pure function ${name}`);
  return Reflect.apply(fn, undefined, args);
}
try {
  for (const origin of candidate.SITREP_MODEL_ORIGINS) {
    const observed = createHash("sha256").update(readFileSync(join(legacyRoot, origin.path))).digest("hex");
    assert.equal(observed, origin.sha256, `Captured source changed: ${origin.path}`);
  }
  const wrapper = join(temporary, "legacy-pure.ts");
  writeFileSync(wrapper, Object.entries(sourceModules).map(([name, file]) => `export * as ${name} from ${JSON.stringify(join(legacyRoot, "shared", `${file}.ts`))};`).join("\n"));
  const build = await Bun.build({ entrypoints: [wrapper], outdir: temporary, target: "bun", format: "esm", define: { "import.meta.env.VITE_PUBLIC_BUILD": "false", "import.meta.env.VITE_BRIEF_HOST": "undefined" } });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));
  const legacy = await import(pathToFileURL(build.outputs[0]!.path).href);
  let cases = 0;
  const compare = (module: string, name: string, args: unknown[]) => {
    const before = invoke(legacy[module], name, structuredClone(args));
    const after = invoke(candidate, name, structuredClone(args));
    assert.equal(comparable(after), comparable(before), `${module}.${name} diverged`);
    cases++;
    return before;
  };
  const records = FROZEN_SITREP_RECORDS.map((record) => {
    const result = compare("schema", "validateRecord", [record.kind, record]);
    if (!result.ok) throw new Error(`Invalid frozen ${record.kind}: ${result.errors.join("; ")}`);
    return result.value;
  });
  const ask = records.find((record) => record.kind === "ask");
  const task = records.find((record) => record.kind === "task");
  const approval = records.find((record) => record.kind === "approval");
  const hold = records.find((record) => record.kind === "hold");
  const answers = [
    { askId: ask.id, action: "answer", choice: "careful", text: "Current synthetic decision", at: "2026-10-29T11:00:00.000Z" },
    { askId: ask.id, action: "answer", choice: "quick", text: "Older record imported last", at: SITREP_CREATED },
  ];
  compare("board", "currentAnswer", [{ ...ask, lastAskedAt: SITREP_REASKED }, answers]);
  compare("board", "waitingReport", [{ records, answers, states: [] }, Date.parse(SITREP_NOW)]);
  compare("board", "askParts", [records, answers, Date.parse(SITREP_NOW)]);
  compare("board", "openApprovals", [records, [{ askId: approval.id, action: "done", text: "", issuedAt: SITREP_CREATED, at: SITREP_CREATED }], Date.parse(SITREP_NOW)]);
  for (const now of [Date.parse(SITREP_NOW) - 1, Date.parse(SITREP_NOW), Date.parse(SITREP_NOW) + 1]) compare("board", "steerState", [{ ...ask, mode: "proceeding", default: "quick", decideBy: SITREP_NOW }, now, []]);
  const state = { kind: "task", id: task.id, steps: { verify: SITREP_CREATED, undo: null }, updatedAt: SITREP_NOW, snoozedUntil: null, snoozes: [{ at: SITREP_CREATED, until: SITREP_NOW }] };
  compare("schema", "validateState", [state]);
  compare("expiry", "expiryOf", [task, state]);
  compare("expiry", "expiryOf", [task, { ...state, steps: { verify: SITREP_CREATED, undo: SITREP_NOW } }]);
  compare("holds", "holdGroups", [records, Date.parse(SITREP_NOW)]);
  compare("recipients", "recipients", [{ ...hold, owner: "SyntheticOwner / SyntheticOfficer / sam / SyntheticOwner" }]);
  for (const kind of ["ship", "order"]) {
    const record = records.find((candidate) => candidate.kind === kind);
    compare("upsert", "applyUpsert", [kind, record.id, record, { title: "Attempted historical rewrite" }, { now: SITREP_NOW, from: record.from }]);
  }
  for (const ref of ["task:task-synthetic", "hold:hold-synthetic", "ask:missing", "TC-1"]) {
    const oldGraph = legacy.deps.depGraph(records);
    const newGraph = candidate.depGraph(records);
    assert.equal(comparable(newGraph.resolve(ref)), comparable(oldGraph.resolve(ref)), `dependency ${ref}`);
    cases++;
  }
  compare("thread", "threadOwner", [ask]);
  compare("thread", "threadOwner", [records.find((record) => record.kind === "progress")]);
  compare("thread", "recentThread", [[{ side: "sam", kind: "ask", id: ask.id, at: SITREP_NOW, text: "Synthetic immutable message", messageId: "20261029T120000000Z-00000000000000000000000000000001" }]]);
  compare("links", "linkCaption", [{ label: "Private report", url: "https://reports.synthetic-example.ts.net/rehearsal.md" }]);
  compare("guard", "approvalUrlKind", ["https://openkey.so/delegate?fixture=synthetic"]);
  const origins = Object.values(sourceModules).map((file) => ({ path: `shared/${file}.ts`, sha256: createHash("sha256").update(readFileSync(join(legacyRoot, "shared", `${file}.ts`))).digest("hex") }));
  console.log(JSON.stringify({ conformance: "passed", cases, synthetic: true, origins }, null, 2));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
}
