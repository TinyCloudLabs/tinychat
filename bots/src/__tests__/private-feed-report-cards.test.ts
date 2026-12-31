import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFeedPosts } from "../feed-post-runtime";
import { PrivateFeedPosts } from "../feed-posts";
import { botIdFor } from "../owner";
import type { GrantStore } from "../secret-store";
import { isTcapReportCard, TCAP_REPORT_FIELD_MAX_CHARS } from "../tcap/index";

const owner = "did:pkh:eip155:1:0x" + "1".repeat(40);
const owners = new Set([owner]);
const main = botIdFor(owner);
const memory = (): GrantStore => ({ load: () => [], save() {}, remove() {} });

const validReport = {
  why: "Weekly sync covered Q1 hiring and cloud budget.",
  found: "Three engineering offers are ready; infra spend dropped 14%.",
  meaning: "Hiring can proceed within the approved runway.",
  nextStep: "Approve the two staff offers before Friday.",
};

const baseCard = {
  topic: "meeting",
  intent: "post",
  title: "Q1 hiring & budget brief",
  body: "Summary from Tuesday's leadership sync.",
  report: validReport,
};

// Dynamic synthetic secret patterns so static secret scanners never match test fixtures.
const FAKE_API_KEY = ["sk", "ant", "abcdef0123456789abcdef0123456789"].join("-");
const FAKE_OPENKEY_LINK = ["https://openkey.so", "a", "oneTapGrant98765"].join("/");
const FAKE_SHARE_LINK = ["https://share.tinycloud.xyz/file", "tc1=" + "z".repeat(24)].join("#");
const FAKE_PEM = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");

const readView = async (posts: PrivateFeedPosts) => {
  const res = await posts.control(new Request("http://gateway/feed-posts/" + encodeURIComponent(owner)));
  expect(res.status).toBe(200);
  return await res.json();
};

test("tool schema advertises optional 4-part report fields with strict caps", () => {
  const posts = new PrivateFeedPosts(memory(), owners);
  const def = posts.tool(main);
  expect(def).toBeDefined();
  expect(def!.inputSchema.required).toEqual(["topic", "intent", "title", "body"]);
  const reportSchema = def!.inputSchema.properties.report;
  expect(reportSchema.additionalProperties).toBe(false);
  expect(reportSchema.required).toEqual(["why", "found", "meaning", "nextStep"]);
  expect(reportSchema.properties.why.maxLength).toBe(TCAP_REPORT_FIELD_MAX_CHARS);
  expect(reportSchema.properties.nextStep.maxLength).toBe(TCAP_REPORT_FIELD_MAX_CHARS);
});

test("valid 4-part report cards persist, validate against TCAP report schema, and coexist with legacy posts", async () => {
  const root = mkdtempSync(join(tmpdir(), "private-feed-report-cards-"));
  const start = () => startFeedPosts(root, owners, async () => new Uint8Array(32).fill(42));
  let runtime = await start();
  try {
    expect(runtime.posts.submit(main, "main", baseCard)).toEqual({ state: "published" });
    // Retry with identical report deduplicates cleanly.
    expect(runtime.posts.submit(main, "main", baseCard)).toEqual({ state: "published" });
    // Backwards-compatible post without report also works.
    expect(runtime.posts.submit(main, "main", {
      topic: "article",
      intent: "post",
      title: "Plain post",
      body: "No structured report attached.",
    })).toEqual({ state: "published" });

    // Restart from sealed disk to verify validInbox accepts both report and non-report cards.
    runtime.stop();
    runtime = await start();
    const parsed = await readView(runtime.posts) as { posts: Array<{ title: string; report?: unknown }> };
    expect(parsed.posts).toHaveLength(2);
    const reportPost = parsed.posts.find(p => p.title === baseCard.title)!;
    expect(isTcapReportCard(reportPost.report)).toBe(true);
    expect(reportPost.report).toEqual(validReport);
    const plainPost = parsed.posts.find(p => p.title === "Plain post")!;
    expect(plainPost.report).toBeUndefined();
  } finally {
    runtime.stop();
    rmSync(root, { force: true, recursive: true });
  }
});

test("malformed 4-part reports are rejected without writing to the inbox", async () => {
  const posts = new PrivateFeedPosts(memory(), owners);
  const badReports: unknown[] = [
    null,
    "not an object",
    { ...validReport, extra: "nope" },
    { why: validReport.why, found: validReport.found, meaning: validReport.meaning },
    { ...validReport, why: "   " },
    { ...validReport, found: "\u202espoofed" },
    { ...validReport, meaning: "x".repeat(TCAP_REPORT_FIELD_MAX_CHARS + 1) },
    { ...validReport, nextStep: "" },
  ];
  for (const report of badReports) {
    expect(posts.submit(main, "main", { ...baseCard, report })).toHaveProperty("error");
  }
  expect((await readView(posts) as { posts: unknown[] }).posts).toEqual([]);
});

test("hasRawSecret refuses credentials and live approval/share links on every field (title, body, and all 4 report parts)", async () => {
  const posts = new PrivateFeedPosts(memory(), owners);
  const cases = [
    { ...baseCard, title: `Key ${FAKE_API_KEY}` },
    { ...baseCard, body: `Approve here: ${FAKE_OPENKEY_LINK}` },
    { ...baseCard, report: { ...validReport, why: `Loaded ${FAKE_API_KEY}` } },
    { ...baseCard, report: { ...validReport, found: `Open ${FAKE_OPENKEY_LINK}` } },
    { ...baseCard, report: { ...validReport, meaning: `Decrypted link ${FAKE_SHARE_LINK}` } },
    { ...baseCard, report: { ...validReport, nextStep: `Paste ${FAKE_PEM}` } },
  ];
  for (const candidate of cases) {
    const res = posts.submit(main, "main", candidate);
    expect(res).toHaveProperty("error");
  }
  expect((await readView(posts) as { posts: unknown[] }).posts).toEqual([]);
});

test("hasRawSecret rejects Unicode format-character (\\p{Cf}) obfuscated secrets across title, body, and all 4 report fields (F4)", async () => {
  const posts = new PrivateFeedPosts(memory(), owners);
  const zwspKey = ["sk", "\u200bproj", "0123456789abcdef01234567"].join("-");
  const wordJoinerKey = ["sk", "\u2060ant", "abcdef0123456789abcdef0123456789"].join("-");
  const shyOpenKey = ["https://openkey.so/a/", "\u00ad", "oneTapGrant98765"].join("");
  const cases = [
    { ...baseCard, title: `Token ${zwspKey}` },
    { ...baseCard, body: `Token ${wordJoinerKey}` },
    { ...baseCard, report: { ...validReport, why: `Token ${zwspKey}` } },
    { ...baseCard, report: { ...validReport, found: `Approve ${shyOpenKey}` } },
    { ...baseCard, report: { ...validReport, meaning: `Key ${wordJoinerKey}` } },
    { ...baseCard, report: { ...validReport, nextStep: `Use ${zwspKey}` } },
  ];
  for (const candidate of cases) {
    expect(posts.submit(main, "main", candidate)).toHaveProperty("error");
  }
  expect((await readView(posts) as { posts: unknown[] }).posts).toEqual([]);
});
