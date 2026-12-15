import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { HistoryJournal } from "../history";
import { botLayout } from "../layout";
import { botIdFor } from "../owner";
const tmp = mkdtempSync(join(tmpdir(), "bot-history-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const account = privateKeyToAccount("0x" + "11".repeat(32) as `0x${string}`);
const owner = "did:pkh:eip155:1:0x" + "22".repeat(20);
const options = { signerDid: `did:pkh:eip155:1:${account.address.toLowerCase()}`, host: "https://node.test", policy: "notice-then-expiry-30-days" as const };
function setup(checkpointDrafts = false) {
  const root = mkdtempSync(join(tmp, "case-"));
  const layout = botLayout(botIdFor(owner), { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") });
  return { layout, journal: new HistoryJournal(layout, { ...options, checkpointDrafts }) };
}
async function receipt(journal: HistoryJournal, change = {}) {
  const batch = journal.pending()!;
  const body = { v: 1, owner, botId: botIdFor(owner), generation: batch.generation, seq: batch.seq,
    challenge: batch.challenge, batchHash: createHash("sha256").update(JSON.stringify(batch)).digest("hex"),
    spaceId: "tinycloud:pkh:eip155:1:0x" + "22".repeat(20) + ":applications", host: options.host, ciphertextHash: "a".repeat(64), ...change };
  return { body, signature: await account.signMessage({ message: "tinychat.bot-history.storage/v1\n" + JSON.stringify(body) }) };
}
test("only a pinned signed receipt covering the pending challenge permits retention, including after restart", async () => {
  const { layout, journal } = setup();
  journal.begin(owner, 1000); journal.append({ type: "user", text: "hello" });
  expect(await journal.verifyCoverage()).toBe(false);
  for (const change of [{ owner: "other" }, { seq: 2 }, { challenge: "b".repeat(64) }, { batchHash: "b".repeat(64) }, { host: "https://other" }]) {
    await expect(journal.accept(await receipt(journal, change))).rejects.toThrow();
  }
  const valid = await receipt(journal);
  await expect(journal.accept({ ...valid, signature: "0x00" })).rejects.toThrow();
  const otherSigner = privateKeyToAccount("0x" + "33".repeat(32) as `0x${string}`);
  await expect(journal.accept({ ...valid, signature: await otherSigner.signMessage({ message: "tinychat.bot-history.storage/v1\n" + JSON.stringify(valid.body) }) })).rejects.toThrow("history_wrong_signer");
  await journal.accept(valid);
  expect(await journal.verifyCoverage()).toBe(true);
  const restored = new HistoryJournal(layout, options);
  expect(await restored.verifyCoverage()).toBe(true);
  await expect(restored.accept(valid)).rejects.toThrow();
  const file = join(layout.dataDir, "history.json");
  const corrupt = JSON.parse(readFileSync(file, "utf8"));
  corrupt.receipts[0].body.challenge = "c".repeat(64);
  writeFileSync(file, JSON.stringify(corrupt));
  await expect(new HistoryJournal(layout, options).verifyCoverage()).rejects.toThrow();
});
test("streamed text is persisted before terminal flush and crash recovery preserves an interrupted reply", () => {
  const { layout, journal } = setup();
  journal.begin(owner, 1000); journal.append({ type: "user", text: "hello" }); journal.startDraft(); journal.delta("partial");
  expect(journal.covered).toBe(false);
  expect(JSON.parse(readFileSync(join(layout.dataDir, "history.json"), "utf8"))).toMatchObject({ v: 1, draft: { text: "partial" } });
  expect(existsSync(join(layout.dataDir, "history.draft.json"))).toBe(false);
  const restored = new HistoryJournal(layout, options);
  const disk = JSON.parse(readFileSync(join(layout.dataDir, "history.json"), "utf8"));
  expect(disk.batches[1].record).toEqual({ type: "assistant", text: "partial", outcome: { type: "interrupted" }, at: expect.any(String) });
  expect(restored.pending()?.seq).toBe(1);
});
function openDraft() {
  const { layout, journal } = setup(true);
  journal.begin(owner, 1000);
  journal.permissionActive(2000, 1000, { kind: "extend", revision: 1, cid: "grant" });
  journal.append({ type: "user", text: "hello" });
  journal.startDraft();
  return { journal, layout, main: join(layout.dataDir, "history.json"), draft: join(layout.dataDir, "history.draft.json") };
}
test("turn completion folds the checkpoint into v1 and the next writer follows the rollback setting", () => {
  const { journal, layout, main, draft } = openDraft();
  journal.delta("first");
  journal.finishDraft({ type: "done", messageId: "reply-1" });
  expect(existsSync(draft)).toBe(false);
  expect(JSON.parse(readFileSync(main, "utf8")).v).toBe(1);
  const next = new HistoryJournal(layout, options);
  expect(next.messages().at(-1)).toMatchObject({ text: "first", id: "reply-1" });
  next.startDraft();
  next.delta("second");
  expect(existsSync(draft)).toBe(false);
  const restored = new HistoryJournal(layout, { ...options, checkpointDrafts: true });
  expect(restored.messages().map(m => m.text)).toEqual(["hello", "first", "second"]);
});
test("a failed marker write can be retried before emitting any text", () => {
  const { journal, layout } = setup(true);
  journal.begin(owner, 1000);
  const temp = join(layout.dataDir, "history.json.new");
  mkdirSync(temp);
  expect(() => journal.startDraft()).toThrow();
  expect(() => journal.delta("lost")).toThrow("history_draft_missing");
  rmSync(temp, { recursive: true });
  journal.startDraft();
  journal.delta("retried");
  journal.finishDraft({ type: "done" });
  expect(new HistoryJournal(layout, options).messages().map(m => m.text)).toEqual(["retried"]);
});
test("each emitted prefix survives reload exactly once without rewriting prior records", () => {
  const chunks = ["a", "\n\n", "\ud83c", "\udf24", " café", "\"\\\t"];
  for (let n = 0; n <= chunks.length; n++) {
    const { layout, journal, main, draft } = openDraft();
    const original = readFileSync(main, "utf8");
    const before = statSync(main);
    for (const chunk of chunks.slice(0, n)) journal.delta(chunk);
    expect(statSync(main).ino).toBe(before.ino);
    expect(readFileSync(main, "utf8")).toBe(original);
    expect(statSync(draft).mode & 0o777).toBe(0o600);
    expect(JSON.parse(original).v).toBe(2);
    expect(() => journal.startDraft()).toThrow("history_draft_active");
    // A replacement in progress is never promoted by the reader.
    writeFileSync(draft + ".new", "incomplete");
    for (let i = 0; i < 2; i++) {
      const restored = new HistoryJournal(layout, options);
      expect(restored.messages().map(m => m.text)).toEqual(["hello", chunks.slice(0, n).join("")]);
      expect(JSON.parse(readFileSync(main, "utf8")).v).toBe(1);
      expect(existsSync(draft)).toBe(false);
      expect(existsSync(draft + ".new")).toBe(false);
    }
  }
});
test("legacy inline draft recovers and orphaned checkpoints never become messages", () => {
  const { layout, main, draft } = openDraft();
  const state = JSON.parse(readFileSync(main, "utf8"));
  const orphan = readFileSync(draft);
  writeFileSync(main, JSON.stringify({ ...state, v: 1, draft: { text: "legacy" } }));
  expect(new HistoryJournal(layout, options).messages().at(-1)?.text).toBe("legacy");
  writeFileSync(draft, orphan);
  expect(new HistoryJournal(layout, options).messages().map(m => m.text)).toEqual(["hello", "legacy"]);
  expect(existsSync(draft)).toBe(false);
});
test("a missing, malformed, wrong-bot, stale-generation or stale-turn draft fails closed", () => {
  const { layout, journal, main, draft } = openDraft();
  journal.delta("first");
  const raw = readFileSync(draft);
  const checkpoint = JSON.parse(raw.toString());
  const original = readFileSync(main, "utf8");
  rmSync(draft);
  expect(() => new HistoryJournal(layout, options)).toThrow("invalid_history_draft");
  for (const override of [{ botId: "a".repeat(64) }, { generation: "b".repeat(32) }, { id: "c".repeat(32) }, { text: 4 }]) {
    writeFileSync(draft, JSON.stringify({ ...checkpoint, ...override }));
    expect(() => new HistoryJournal(layout, options)).toThrow("invalid_history_draft");
    expect(readFileSync(main, "utf8")).toBe(original);
  }
  writeFileSync(draft, raw);
  expect(new HistoryJournal(layout, options).messages().at(-1)?.text).toBe("first");
});
test("a signed receipt, an activity and a revoke during a turn preserve its draft and coverage barrier", async () => {
  const { layout, journal, main } = openDraft();
  journal.delta("one");
  const batch = journal.pending()!;
  // Sign the original batch hash. Staged ciphertext is outside that hash.
  const signed = await receipt(journal);
  journal.stage({ seq: batch.seq, challenge: batch.challenge, batchHash: signed.body.batchHash, envelope: {} });
  await journal.accept(signed);
  expect(journal.covered).toBe(false);
  journal.append({ type: "activity", verb: "ran_commands", id: "event", count: 1, at: "now" });
  journal.delta(" two");
  journal.permissionExpired(1500, owner, 1500, { kind: "revoke", revision: 1, cid: "grant" });
  const restored = new HistoryJournal(layout, options);
  expect(restored.permission?.revoked).toBe(true);
  expect(restored.activities()).toHaveLength(1);
  expect(restored.messages().at(-1)?.text).toBe("one two");
  expect(restored.pending()?.seq).toBe(2);
  expect(JSON.parse(readFileSync(main, "utf8")).batches[2].record.outcome.type).toBe("interrupted");
  expect(await restored.verifyCoverage()).toBe(false);
});
test("a failed checkpoint or final commit leaves the last successful prefix recoverable", () => {
  const { journal, layout, draft, main } = openDraft();
  journal.delta("durable");
  mkdirSync(draft + ".new");
  expect(() => journal.delta(" not sent")).toThrow();
  rmSync(draft + ".new", { recursive: true });
  expect(JSON.parse(readFileSync(draft, "utf8")).text).toBe("durable");
  mkdirSync(main + ".new");
  expect(() => journal.finishDraft({ type: "done" })).toThrow();
  expect(journal.messages()).toHaveLength(1);
  rmSync(main + ".new", { recursive: true });
  journal.recoverDraft();
  journal.recoverDraft();
  expect(journal.messages().map(m => m.text)).toEqual(["hello", "durable"]);
  expect(new HistoryJournal(layout, options).messages().at(-1)?.text).toBe("durable");
});
test("wrong owner and admission past the journal budget are refused", () => {
  const { journal } = setup();
  expect(() => journal.begin("other", 1)).toThrow();
  expect(() => journal.begin(owner, 9 * 1024 * 1024)).toThrow("history_full");
});

test("permission expiry never permits deletion before rendered notice; exact day 30 and delayed notice rules persist", () => {
  const { journal, layout } = setup();
  const expiry = 1_000_000;
  const day = 86_400_000;
  journal.begin(owner, 1000); journal.append({ type: "user", text: "uncopied" });
  journal.permissionExpired(expiry, owner, expiry);
  expect(journal.expiryDue(expiry + 90 * day)).toBe(false);
  const notice = journal.notice()!;
  expect(() => journal.acknowledgeNotice(notice.id, expiry + 60_000, expiry)).toThrow("notice_date_mismatch");
  journal.acknowledgeNotice(notice.id, expiry, expiry);
  expect(journal.expiryDue(expiry + 30 * day - 1)).toBe(false);
  expect(journal.expiryDue(expiry + 30 * day)).toBe(true);
  expect(new HistoryJournal(layout, options).expiryDue(expiry + 30 * day)).toBe(true);
  const later = setup().journal;
  later.permissionExpired(expiry, owner, expiry);
  const delayed = expiry + 40 * day;
  later.acknowledgeNotice(later.notice()!.id, delayed, delayed);
  expect(later.expiryDue(delayed + 30 * day - 1)).toBe(false);
  expect(later.expiryDue(delayed + 30 * day)).toBe(true);
});

test("reconnect cancels expiry deletion and an old expiry report cannot undo renewed authority", () => {
  const { journal } = setup();
  const expiry = 1_000_000;
  const day = 86_400_000;
  journal.permissionExpired(expiry, owner, expiry);
  journal.append({ type: "user", text: "retry me" });
  journal.acknowledgeNotice(journal.notice()!.id, expiry, expiry);
  journal.permissionActive(expiry + 60 * day, expiry + day);
  expect(journal.notice()).toBeUndefined();
  expect(journal.expiryDue(expiry + 90 * day)).toBe(false);
  expect(journal.pending()?.record).toEqual({ type: "user", text: "retry me" });
  journal.permissionExpired(expiry, owner, expiry + 2 * day);
  expect(journal.notice()).toBeUndefined();
});

test("corrupt notice acknowledgment cannot authorize deleting uncopied history", () => {
  const { journal, layout } = setup();
  journal.permissionExpired(1000, owner, 1000);
  const path = join(layout.dataDir, "history.json");
  const value = JSON.parse(readFileSync(path, "utf8"));
  value.notice.deliveredAt = "forged"; value.notice.deleteAt = 0;
  writeFileSync(path, JSON.stringify(value));
  expect(() => new HistoryJournal(layout, options)).toThrow("invalid_history_notice");
});
test("a receipt signed under the node's other production name stays valid after the host switch (TC-2923)", async () => {
  const root = mkdtempSync(join(tmp, "case-"));
  const layout = botLayout(botIdFor(owner), { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") });
  const tee = new HistoryJournal(layout, { ...options, host: "https://tee.node.tinycloud.xyz" });
  tee.begin(owner, 1000); tee.append({ type: "user", text: "hello" });
  await tee.accept(await receipt(tee, { host: "https://tee.node.tinycloud.xyz" }));
  const switched = new HistoryJournal(layout, { ...options, host: "https://node.tinycloud.xyz" });
  expect(await switched.verifyCoverage()).toBe(true);
  switched.append({ type: "user", text: "again" });
  await switched.accept(await receipt(switched, { host: "https://tee.node.tinycloud.xyz" }));
  expect(await switched.verifyCoverage()).toBe(true);
});
