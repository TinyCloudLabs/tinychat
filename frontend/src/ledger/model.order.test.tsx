import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { LedgerView } from "./LedgerView";
import { foldLedger, orderForOwner, type LedgerRecord, type LedgerRow } from "./model";

const now = Date.parse("2026-11-23T14:00:00Z");
const did = "did:key:z6MkgkxZDxuPYD1yePpj5uErkD7NCDr48BRr6tDMShmwCaeJ";
const agent = bytesToHex(sha256(new TextEncoder().encode(did))).slice(0, 16);
const base: LedgerRow = { id: "a/t", title: "T", stage: "Building", stageSince: "2026-11-23T12:00:00Z", agentLabel: "Agent a", blockedBy: 0, blocks: 0 };
test("owner order: waiting on you, then blocked, then in progress, then finished; stable inside a group", () => {
  const rows: LedgerRow[] = [
    { ...base, id: "checked", stage: "Checked" },
    { ...base, id: "building-1" },
    { ...base, id: "released", stage: "Released" },
    { ...base, id: "blocked-by-task", blockedBy: 1 },
    { ...base, id: "building-2", stage: "Planned" },
    { ...base, id: "waiting", condition: "Waiting on you" },
    { ...base, id: "blocked-cond", condition: "Blocked: needs the invoice" },
    { ...base, id: "dropped", stage: "Dropped" },
    { ...base, id: "done-unchecked", stage: "Done by agent, not checked" },
  ];
  expect(orderForOwner(rows).map((row) => row.id)).toEqual(["waiting", "blocked-by-task", "blocked-cond", "building-1", "building-2", "released", "done-unchecked", "checked", "dropped"]);
});

test("a blocked row names the visible tasks it waits on", () => {
  const event = (task: string, title: string, extra: Record<string, unknown> = {}): LedgerRecord => ({
    key: `xyz.tinycloud.tinyapps.tasks/task/${agent}/${task}/20261123T120000000000000Z-aabbccdd.json`,
    value: { taskId: task, title, stage: "Building", stageSince: "2026-11-23T10:00:00Z", agent: did, ...extra },
  });
  const rows = foldLedger([event("ship", "Ship the report", { blockedBy: [`${agent}/figures`, `${agent}/gone`] }), event("figures", "Get the Q3 figures")], now);
  const ship = rows.find((row) => row.id === `${agent}/ship`)!;
  expect(ship.blockers).toEqual(["Get the Q3 figures"]);
  const html = renderToStaticMarkup(<LedgerView rows={[ship]} now={now} state="ready" onRefresh={() => {}} />);
  expect(html).toContain("Blocked by Get the Q3 figures");
});

test("a loaded empty ledger says there are no tasks, not the app name", () => {
  const html = renderToStaticMarkup(<LedgerView rows={[]} now={0} state="ready" onRefresh={() => {}} />);
  expect(html).toContain(">No tasks<");
});
