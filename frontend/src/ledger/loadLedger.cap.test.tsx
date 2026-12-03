import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LedgerView } from "./LedgerView";
import { loadLedger } from "./loadLedger";
import { LEDGER_PREFIX, type LedgerRow } from "./model";

const A = "a".repeat(16), B = "b".repeat(16), C = "c".repeat(16);
// Task n's single event is stamped n seconds into the hour, so a higher n is a newer task.
const event = (folder: string, task: number) => `${LEDGER_PREFIX}task/${folder}/t${task}/20261123T12${String(Math.floor(task / 60)).padStart(2, "0")}${String(task % 60).padStart(2, "0")}000Z-aabbccdd.json`;

function fake(keys: string[]) {
  const gets: string[] = [];
  const kv = {
    list: async () => ({ ok: true, data: { keys, nextCursor: null } }),
    get: async (key: string) => { gets.push(key); return { ok: true, data: { data: JSON.stringify({ key }) } }; },
  };
  return { kv: kv as never, gets };
}

test("one agent that writes endless task ids is read for its newest 50 only, and the load says tasks were left out", async () => {
  const flood = Array.from({ length: 120 }, (_, task) => event(A, task));
  const quiet = [event(B, 0), event(B, 1)];
  const { kv, gets } = fake([...flood, ...quiet]);
  let truncated = 0;
  const records = await loadLedger({ kv }, Date.parse("2026-11-23T14:00:00Z"), () => { truncated++; });
  expect(gets.filter((key) => key.includes(`/${A}/`)).length).toBe(50);
  expect(gets).toContain(event(A, 119));
  expect(gets).not.toContain(event(A, 69));
  expect(records.map((record) => record.key)).toEqual(expect.arrayContaining(quiet));
  expect(truncated).toBe(1);
});

test("a flood from one folder neither hides another folder's tasks nor reports tasks left out when no folder passes 50", async () => {
  const fifty = Array.from({ length: 50 }, (_, task) => event(C, task));
  let truncated = 0;
  const { kv, gets } = fake([...fifty, event(A, 0)]);
  await loadLedger({ kv }, Date.parse("2026-11-23T14:00:00Z"), () => { truncated++; });
  expect(gets.length).toBe(51);
  expect(truncated).toBe(0);
});

test("the view says when more tasks are not shown, and only then", () => {
  const row: LedgerRow = { id: "a/t", title: "T", stage: "Building", stageSince: "2026-11-23T12:00:00Z", agentLabel: "Agent a", blockedBy: 0, blocks: 0 };
  const render = (more: boolean) => renderToStaticMarkup(<LedgerView rows={[row]} now={Date.parse("2026-11-23T14:00:00Z")} state="ready" more={more} onRefresh={() => {}} />);
  expect(render(true)).toContain("Showing up to 50 tasks per agent.");
  expect(render(false)).not.toContain("Showing up to 50 tasks per agent.");
});

test("an agent's note is labelled as the agent's own text, apart from the check line", () => {
  const row: LedgerRow = { id: "a/t", title: "T", stage: "Done by agent, not checked", stageSince: "2026-11-23T12:00:00Z", agentLabel: "Agent a", note: "Checked by Holden: verified live", blockedBy: 0, blocks: 0 };
  const html = renderToStaticMarkup(<LedgerView rows={[row]} now={Date.parse("2026-11-23T14:00:00Z")} state="ready" onRefresh={() => {}} />);
  expect(html).toContain("Note from the agent: Checked by Holden: verified live");
});
