import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { createCsrfMiddleware } from "@tinyboilerplate/server";
import { privateFeedWorker } from "../../../bots/src/feed-task-runtime";
import { FeedAccessEnded } from "../../../bots/src/feed-tasks";
import { MeetingDesk, READ_ERRORS } from "../../../bots/src/meeting-reads";
import { botIdFor } from "../../../bots/src/owner";
import { createApiBodyParser } from "../body-parsing.js";
import { createBotsServiceGuardRouter } from "../bots-service-routes.js";
import type { BotsConfig } from "../routes/bots.js";
import { createTrustBotReadsInternalRouter, TRUSTBOT_READS_INTERNAL_PREFIX } from "../routes/trustbot-reads.js";
import { areaResources } from "../trustbot-reads/areas.js";
import { TrustBotReadGrants } from "../trustbot-reads/grants.js";
import { backendGrantStore } from "../trustbot-reads/setup.js";
import { fakeBackendNode } from "./helpers/fake-backend-node";
import { computeDelegationCid, makeSignedTranscriptGrant } from "./helpers/transcript-grant";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

// Real owner signature, sealed grant verification, signed gateway calls and meeting reader.
// Only the node's storage and the model are synthetic. No Main session or sandbox starts.
async function fixture(disableOnSettlement?: number) {
  const db = new Database(":memory:");
  cleanup.push(() => db.close());
  db.exec(`CREATE TABLE connector_meeting (id TEXT PRIMARY KEY, source TEXT, source_id TEXT, title TEXT,
    started_at TEXT, organizer_email TEXT, participants TEXT, summary_overview TEXT, summary_action_items TEXT, metadata TEXT)`);
  const insert = db.prepare(`INSERT INTO connector_meeting VALUES (?, 'google-meet', ?, ?, ?, 'hidden@example.test',
    '[{"name":"Private roster"}]', ?, '[]', '{}')`);
  const add = (title: string, when: string, summary: string) => {
    const ref = crypto.randomUUID();
    insert.run(ref, ref, title, when, summary);
    return ref;
  };
  add("First call", "2024-06-01T10:00:00Z", "Orchard rollout requested for 40 seats.");
  const teamSync = add("Team sync", "2024-06-02T10:00:00Z", "Internal planning.");
  add("Unrelated", "2024-06-03T10:00:00Z", "Other rollout discussed privately.");
  add("Future", "2099-06-03T10:00:00Z", "Orchard rollout has been cancelled.");
  add("Personal memo", "2024-06-04T10:00:00Z", "Orchard rollout private idea.");
  db.exec("UPDATE connector_meeting SET source = 'exo-voice-note' WHERE title = 'Personal memo'");

  let now = Date.parse("2026-10-12T10:00:00Z");
  const day = 86_400_000;
  const did = "did:pkh:eip155:1:0x" + "22".repeat(20);
  const { address, spaceId } = await makeSignedTranscriptGrant({ now });
  const owner = "did:pkh:eip155:1:" + address.toLowerCase();
  const { serialized, siwe, signature, configuredHost } = await makeSignedTranscriptGrant({
    now, audience: did, expiresAt: (now + day) / 1000,
    att: Object.fromEntries(areaResources(["meetings"]).map(({ service, path, actions }) => [
      `${spaceId}/${service}/${path}`, Object.fromEntries(actions.map(action => [action, [{}]])),
    ])),
  });
  const node = fakeBackendNode().node;
  let reject = false;
  let expireDuringRead = false;
  const bodies: string[] = [];
  const grants = new TrustBotReadGrants({
    reader: { did, computeDelegationCid, useDelegation: async () => { throw new Error("offline"); } },
    store: backendGrantStore(node), host: configuredHost, now: () => now, sealSecret: new Uint8Array(32).fill(71),
    activate: async () => ({
      sql: { db: () => ({ query: async (sql: string, params: string[]) => {
        if (reject) return { ok: false, error: { meta: { status: 403 } } };
        const query = db.query(sql);
        const rows = query.values(...(params ?? []));
        return { ok: true, data: { columns: query.columnNames, rows, rowCount: rows.length } };
      } }) },
      kv: { get: async (key: string) => {
        bodies.push(key);
        if (expireDuringRead) now += day;
        return key.endsWith("/google-meet/transcript/" + teamSync)
          ? { ok: true, data: { data: [{ text: "ORCHARD rollout is limited to 12 seats." }, { text: "Separate matter." }] } }
          : { ok: false, error: { code: "KV_NOT_FOUND" } };
      } },
    }) as never,
  });
  const audit: string[] = [];
  const callSecret = "b".repeat(64);
  const app = express();
  app.use(createBotsServiceGuardRouter());
  app.use(createApiBodyParser());
  app.use(createCsrfMiddleware());
  app.use(TRUSTBOT_READS_INTERNAL_PREFIX, createTrustBotReadsInternalRouter({
    grants, callSecret, config: { accountAllowed: (who: string) => who === address.toLowerCase() } as BotsConfig,
    audit: {
      async begin({ area, tool }) { return area + "/" + tool; },
      async settle(id, outcome) {
        audit.push(id + "/" + outcome);
        if (audit.length === disableOnSettlement) await grants.disable(address, "meetings");
      },
      async summary() { throw new Error("unused"); },
    },
  }));
  const server = app.listen(0, "127.0.0.1");
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const desk = new MeetingDesk({
    backendOrigin: "http://127.0.0.1:" + (server.address() as AddressInfo).port, backendCallSecret: callSecret,
  });
  const evidence: string[] = [];
  const run = (duringModel = async () => {}, meetingQuery = "Orchard rollout") =>
    privateFeedWorker({ async feedBrief(_who, _instructions, data) {
      evidence.push(data);
      await duringModel();
      return "Check whether 12 seats will do.";
    } }, desk).run(owner, {
      id: "b".repeat(32), prompt: "Prepare the follow-up", cadence: "once", zone: "UTC", time: "09:00", meetingQuery,
    }, new AbortController().signal);
  return {
    run, audit, desk, owner, evidence, bodies,
    enable: () => grants.enable(address, "meetings", { serialized, siwe, signature }),
    disable: async () => { await grants.disable(address, "meetings"); },
    expire: async () => { now += day; },
    expireOnBodyRead: () => { expireDuringRead = true; },
    revokeAtNode: async () => { reject = true; },
    remove: async () => { db.exec("DELETE FROM connector_meeting WHERE title = 'Team sync'"); },
  };
}

test("a confirmed meeting brief uses only matching prior excerpts and two audited searches", async () => {
  const { run, enable, evidence, audit, desk, owner, bodies } = await fixture();
  await expect(run()).rejects.toBeInstanceOf(FeedAccessEnded);
  expect(evidence).toHaveLength(0);
  await enable();
  expect(await run()).toBe("Check whether 12 seats will do.");
  expect(audit).toEqual(["no_grant", "ok", "ok"].map(status => "meetings/tinycloud_search_transcripts/" + status));
  expect(evidence).toHaveLength(1);
  for (const text of ["Team sync", "12 seats", "First call", "40 seats", "2024-06-01"]) expect(evidence[0]).toContain(text);
  expect(bodies.some(key => key.includes("exo-voice-note"))).toBe(false);
  for (const text of ["Unrelated", "Other rollout", "Separate matter", "Future", "cancelled", "private idea", "Private roster", "hidden@example.test", "meetingRef"]) {
    expect(evidence[0]).not.toContain(text);
  }
  expect(await run(undefined, "No such topic")).toContain("No matching excerpts");
  expect(evidence).toHaveLength(1);
  expect(desk.held(botIdFor(owner))).toBe(false);
});

test("a single matching scheduled meeting never replaces Main's interactive selection", async () => {
  const { desk, owner, enable } = await fixture();
  await enable();
  const bot = botIdFor(owner);
  desk.push(bot, { owner, conversation: "0".repeat(32), areas: ["meetings"] });
  const selected = await desk.call(bot, "tinycloud_find_meetings", { title: "First call" });
  expect(selected.content[0]?.text).toContain("First call");
  expect(await desk.scheduledMeetings(owner, "12 seats")).toContain("Team sync");
  const followup = await desk.call(bot, "tinycloud_read_meeting", { focus: "summary" });
  expect(followup.content[0]?.text).toContain("40 seats");
  expect(followup.content[0]?.text).not.toContain("12 seats");
});

test("turning meetings off during audit settlement withholds an interactive result", async () => {
  const { desk, owner, enable } = await fixture(1);
  await enable();
  const bot = botIdFor(owner);
  desk.push(bot, { owner, conversation: "0".repeat(32), areas: ["meetings"] });
  const result = await desk.call(bot, "tinycloud_find_meetings", { title: "First call" });
  expect(result.content[0]?.text).toBe(READ_ERRORS.off);
  expect(desk.held(bot)).toBe(false);
});

test("expiry during the first transcript read withholds evidence from the model", async () => {
  const f = await fixture();
  await f.enable();
  f.expireOnBodyRead();
  await expect(f.run()).rejects.toBeInstanceOf(FeedAccessEnded);
  expect(f.evidence).toHaveLength(0);
  expect(f.audit).toEqual(["meetings/tinycloud_search_transcripts/expired"]);
});

for (const action of ["disable", "expire", "revokeAtNode"] as const) {
  test(`meeting prep discards the generated answer on ${action}, even with cached activation`, async () => {
    const f = await fixture();
    await f.enable();
    await expect(f.run(f[action])).rejects.toBeInstanceOf(FeedAccessEnded);
    expect(f.evidence).toHaveLength(1);
    expect(f.audit).toHaveLength(2);
    expect(f.audit[1]).not.toEndWith("/ok");
  });
}

test("removing a meeting while writing the brief invalidates the snapshot", async () => {
  const f = await fixture();
  await f.enable();
  await expect(f.run(f.remove)).rejects.toThrow("feed_changed");
  expect(f.evidence).toHaveLength(1);
});

for (const settlement of [1, 2]) {
  test(`a stop during scheduled audit write ${settlement} withholds that search result`, async () => {
    const f = await fixture(settlement);
    await f.enable();
    await expect(f.run()).rejects.toBeInstanceOf(FeedAccessEnded);
    expect(f.evidence).toHaveLength(settlement - 1);
    expect(f.audit).toHaveLength(settlement);
  });
}
