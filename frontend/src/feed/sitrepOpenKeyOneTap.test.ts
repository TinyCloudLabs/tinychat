import { expect, test } from "bun:test";
import { parseLink } from "@tinycloud/share-envelope/links";
import {
  APPROVAL_TYPES,
  approvalUrlKind,
  availableSnoozePresets,
  emptySitrepOwnerData,
  findRecordSecrets,
  findSecrets,
  isValidOpenKeyOneTapUrl,
  parseSitrepCardPayload,
  projectSitrepCard,
  redactSecrets,
  validateAnswer,
  validateRecord,
  validateSitrepAction,
} from "@tinyboilerplate/core/feed/sitrep";
import {
  OPENKEY_ONE_TAP_ALT_URL,
  OPENKEY_ONE_TAP_CONFORMANCE_VECTORS,
  OPENKEY_ONE_TAP_RECORD_VECTORS,
  OPENKEY_ONE_TAP_VALID_RECORD,
  OPENKEY_ONE_TAP_VALID_URL,
  OPENKEY_SECRET_PROBES,
} from "./sitrep.conformance";

function parseEnvelopeShortOneTap(raw: string): boolean {
  if (/\s/.test(raw)) return false;
  if (!/^https:\/\/openkey\.so\/a\/[a-z2-7]{26}#v=4&k=[A-Za-z0-9_-]{43}&c=bafkrei[a-z2-7]{52}$/.test(raw)) {
    return false;
  }
  try {
    const u = new URL(raw);
    if (u.href !== raw) return false;
    const parsed = parseLink(raw, { trustedOrigins: ["https://openkey.so"] });
    return parsed.form === "short" && parsed.pathType === "openkey-approval-request" && u.pathname.slice(3) === parsed.id;
  } catch {
    return false;
  }
}

test("OPENKEY_ONE_TAP_CONFORMANCE_VECTORS match approvalUrlKind, isValidOpenKeyOneTapUrl, and @tinycloud/share-envelope parseLink", () => {
  for (const vector of OPENKEY_ONE_TAP_CONFORMANCE_VECTORS) {
    const expected = vector.valid ? "openkey-one-tap" : null;
    expect(approvalUrlKind(vector.url), vector.name).toBe(expected);
    expect(isValidOpenKeyOneTapUrl(vector.url), vector.name).toBe(vector.valid);
    expect(parseEnvelopeShortOneTap(vector.url), `${vector.name} vs share-envelope`).toBe(vector.valid);
  }
  // Explicit bcl_ short-id rejection across core, envelope, and secret guard
  expect(approvalUrlKind("https://openkey.so/a/bcl_x")).toBeNull();
  expect(findRecordSecrets("approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, url: "https://openkey.so/a/bcl_x" }).map((f) => f.path)).toEqual(["url"]);
});

test("findSecrets and redactSecrets refuse every one-tap conformance vector, share fragments, and secret probes", () => {
  for (const vector of OPENKEY_ONE_TAP_CONFORMANCE_VECTORS) {
    expect(findSecrets(vector.url).length, `findSecrets(${vector.name})`).toBeGreaterThan(0);
    expect(findSecrets(`Approve via ${vector.url} now`).length, `embedded findSecrets(${vector.name})`).toBeGreaterThan(0);
    expect(redactSecrets(`Approve via ${vector.url} now`), `redactSecrets(${vector.name})`).not.toContain(vector.url);
  }
  for (const [label, probe] of Object.entries(OPENKEY_SECRET_PROBES)) {
    expect(findSecrets(probe).length, `findSecrets(${label})`).toBeGreaterThan(0);
    expect(redactSecrets(probe), `redactSecrets(${label})`).not.toContain(probe);
  }
});

test("findRecordSecrets refuses /a/ one-tap links everywhere except exact approval.url slot with approvalType=openkey & codeExpected!=true", () => {
  expect(findRecordSecrets("approval", { ...OPENKEY_ONE_TAP_VALID_RECORD })).toEqual([]);
  expect(findRecordSecrets("approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, url: OPENKEY_ONE_TAP_ALT_URL })).toEqual([]);

  const disallowedSlots: Array<[string, Record<string, unknown>, string[]]> = [
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, title: `Approve ${OPENKEY_ONE_TAP_VALID_URL}` }, ["title"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, body: `Click ${OPENKEY_ONE_TAP_VALID_URL}` }, ["body"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, permissions: `Grant via ${OPENKEY_ONE_TAP_VALID_URL}` }, ["permissions"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, links: [{ label: "One-tap", url: OPENKEY_ONE_TAP_VALID_URL }] }, ["links.0.url"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, choices: [{ id: "ok", label: `Open ${OPENKEY_ONE_TAP_VALID_URL}` }] }, ["choices.0.label"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, context: { ...OPENKEY_ONE_TAP_VALID_RECORD.context, whyNow: OPENKEY_ONE_TAP_VALID_URL } }, ["context.whyNow"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, codeExpected: true }, ["url"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, approvalType: "go" }, ["url"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, approvalType: "secret" }, ["url"]],
    ["approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, approvalType: "claude" }, ["url"]],
    ["ask", { title: "Ask", body: "Text", steps: [{ id: "s1", label: OPENKEY_ONE_TAP_VALID_URL }] }, ["steps.0.label"]],
    ["task", { title: "Task", body: OPENKEY_ONE_TAP_VALID_URL }, ["body"]],
    ["ship", { title: "Ship", body: "Ship", links: [{ label: "Ref", url: OPENKEY_ONE_TAP_VALID_URL }] }, ["links.0.url"]],
    ["decision", { title: "Plain decision card", body: OPENKEY_ONE_TAP_VALID_URL }, ["body"]],
  ];
  for (const [kind, value, expectedPaths] of disallowedSlots) {
    expect(findRecordSecrets(kind, value).map((f) => f.path), `${kind}:${expectedPaths.join(",")}`).toEqual(expectedPaths);
  }
  for (const vector of OPENKEY_ONE_TAP_CONFORMANCE_VECTORS.filter((v) => !v.valid)) {
    expect(findRecordSecrets("approval", { ...OPENKEY_ONE_TAP_VALID_RECORD, url: vector.url }).map((f) => f.path), vector.name).toEqual(["url"]);
  }
});

test("validateRecord enforces OPENKEY_ONE_TAP_RECORD_VECTORS (C1 owner pin, 24h TTL, codeExpected=false) and retires delegation", () => {
  expect(APPROVAL_TYPES).toEqual(["openkey", "claude", "secret", "go"]);
  for (const vector of OPENKEY_ONE_TAP_RECORD_VECTORS) {
    const res = validateRecord("approval", vector.record);
    expect(res.ok, `${vector.name}: ${res.ok ? "ok" : res.errors.join("; ")}`).toBe(vector.valid);
  }
  // Non-one-tap code-mode OpenKey approval remains valid without ownerPinned/24h one-tap URL requirements
  const codeMode = validateRecord("approval", {
    kind: "approval",
    id: "approval-openkey-code",
    title: "Grant vault code access",
    body: "Approve and paste the one-time code.",
    from: "SyntheticAgent",
    links: [],
    createdAt: "2026-12-14T16:00:00Z",
    updatedAt: "2026-12-14T16:00:00Z",
    approvalType: "openkey",
    url: "https://openkey.so/delegate?fixture=synthetic",
    issuedAt: "2026-12-14T16:00:00Z",
    codeExpected: true,
    status: "open",
    context: OPENKEY_ONE_TAP_VALID_RECORD.context,
  });
  expect(codeMode.ok).toBe(true);
});

test("parseSitrepCardPayload strips Courier-relayed one-tap approvals", () => {
  const payload = { version: 1, record: OPENKEY_ONE_TAP_VALID_RECORD };
  expect(parseSitrepCardPayload(payload)).not.toBeNull();
  expect(parseSitrepCardPayload(payload, { courier: true })).toBeNull();

  // Regular consent-page OpenKey approval without one-tap URL can still parse if non-bearer
  const consentPayload = {
    version: 1,
    record: {
      ...OPENKEY_ONE_TAP_VALID_RECORD,
      url: "https://openkey.so/delegate?fixture=synthetic",
      codeExpected: true,
    },
  };
  expect(parseSitrepCardPayload(consentPayload, { courier: true })).not.toBeNull();
});

test("availableSnoozePresets clamps strictly before expiresAt and hides all presets when none qualify", () => {
  const now = Date.parse("2026-12-14T16:00:00.000Z");
  expect(availableSnoozePresets(now, "2026-12-14T16:15:00.000Z")).toEqual([]);
  const twoHours = availableSnoozePresets(now, "2026-12-14T18:00:00.000Z");
  expect(twoHours.map((p) => p.label)).toEqual(["In 1 hour"]);
  const full = availableSnoozePresets(now, "2026-12-16T00:00:00.000Z");
  expect(full.length).toBeGreaterThan(1);
});

test("validateAnswer and validateSitrepAction handle decline, reissue, and refuse http(s) URLs in code answers", () => {
  const recResult = validateRecord("approval", OPENKEY_ONE_TAP_VALID_RECORD);
  expect(recResult.ok).toBe(true);
  if (!recResult.ok) return;
  const openRec = recResult.value;
  const expiredRec = { ...openRec, status: "expired" as const };

  // Refuse pasted OpenKey URLs inside answer text
  const urlCode = validateAnswer({
    askId: openRec.id,
    action: "code",
    text: OPENKEY_ONE_TAP_VALID_URL,
    issuedAt: openRec.issuedAt,
    at: "2026-12-14T16:05:00Z",
  });
  expect(urlCode.ok).toBe(false);

  const httpsAnswer = validateAnswer({
    askId: openRec.id,
    action: "code",
    text: "https://openkey.so/delegate",
    issuedAt: openRec.issuedAt,
    at: "2026-12-14T16:05:00Z",
  });
  expect(httpsAnswer.ok).toBe(false);

  // decline works on open and expired approvals; done requires open non-expired; reissue requires expired openkey
  const declined = validateSitrepAction(
    openRec,
    "sitrep.answer",
    { askId: openRec.id, action: "decline", text: "", issuedAt: openRec.issuedAt, at: "2026-12-14T16:05:00Z" },
    "2026-12-14T16:05:00Z",
  );
  expect(declined.type).toBe("sitrep.answer");
  if (declined.type === "sitrep.answer") expect(declined.value.action).toBe("decline");
  const declinedLate = validateSitrepAction(
    expiredRec,
    "sitrep.answer",
    { askId: openRec.id, action: "decline", text: "", issuedAt: openRec.issuedAt, at: "2026-12-14T18:05:00Z" },
    "2026-12-14T18:05:00Z",
  );
  if (declinedLate.type === "sitrep.answer") expect(declinedLate.value.action).toBe("decline");

  expect(() =>
    validateSitrepAction(
      openRec,
      "sitrep.answer",
      { askId: openRec.id, action: "reissue", text: "", issuedAt: openRec.issuedAt, at: "2026-12-14T16:05:00Z" },
      "2026-12-14T16:05:00Z",
    ),
  ).toThrow();
  const reissued = validateSitrepAction(
    expiredRec,
    "sitrep.answer",
    { askId: openRec.id, action: "reissue", text: "", issuedAt: openRec.issuedAt, at: "2026-12-14T18:05:00Z" },
    "2026-12-14T18:05:00Z",
  );
  if (reissued.type === "sitrep.answer") {
    expect(reissued.value.action).toBe("reissue");
    const owner = emptySitrepOwnerData();
    owner.answers.push({ sourceKey: "s1", card: { kind: "approval", id: openRec.id }, value: reissued.value });
    const projected = projectSitrepCard(expiredRec, [expiredRec], owner, Date.parse("2026-12-14T18:05:00Z"));
    expect(projected.attention).toBe("handled");
    expect(projected.needsAction).toBe(false);
  }
});
