/**
 * A card from an agent the owner connected never passes through the board's secret guard. The Home store hands the
 * feed that card without what the guard would have refused (a one-tap approval link, a key): not in its title, its
 * body or its plain payload, so it is on no part of the card, row or Details. The typed record is left as sent, so a
 * card the guard refuses stays unsupported rather than turning into a clean-looking one.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { feedResourceNames, initializeFeedDatabases, publishFeedCard, type FeedCard, type FeedDatabase } from "@tinycloud/sdk-services/feed";
import { useLocalThreadStorage } from "../lib/threadStore";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "./feedStore";
import { syntheticRecord } from "./sitrep.fixtures";
import { findSecrets, isHttpsUrl, parseSitrepCardPayload, redactSecrets } from "@tinyboilerplate/core/feed/sitrep";

const TAP = `https://openkey.so/a/${"a".repeat(26)}#v=4&k=${"A".repeat(43)}&c=bafkrei${"a".repeat(52)}`;
const KEY = `sk-ant-${"a1B2".repeat(8)}`;

const databases: Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function sqliteHandle(database: Database): FeedDatabase {
  const execute: FeedDatabase["execute"] = async (sql, params = []) => {
    const result = database.query(sql).run(...params);
    return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
  };
  return {
    query: async <T>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      const statement = database.query(sql);
      const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    execute,
    async batch(statements) {
      database.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          const result = await execute(statement.sql, statement.params);
          if (!result.ok) throw new Error(result.error.message);
          results.push(result.data);
        }
        database.exec("COMMIT");
        return { ok: true, data: { results } };
      } catch (error) { database.exec("ROLLBACK"); throw error; }
    },
  };
}

function value<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message);
  return result.data as T;
}

async function connectedAgent(card: FeedCard) {
  const handles = new Map<string, FeedDatabase>();
  const handle = (resource: string) => {
    let existing = handles.get(resource);
    if (!existing) { const database = new Database(":memory:"); databases.push(database); existing = sqliteHandle(database); handles.set(resource, existing); }
    return existing;
  };
  const registry = new Database(":memory:");
  databases.push(registry);
  handles.set(HOME_FEED_RESOURCE, sqliteHandle(registry));
  const client = { spaceId: "isolated-feed-registry-test", hooks: {}, sql: { db: handle } };
  const source = createHomeFeedSource(useLocalThreadStorage(client as unknown as TinyCloudWeb));
  await source.load();
  const resources = value(feedResourceNames("xyz.tinycloud.tinychat/feed", "isolatedtest"));
  const output = handle(resources.outputResource);
  value(await initializeFeedDatabases({ output, responses: handle(resources.responseResource) }));
  registry.query("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)")
    .run("isolated-agent", "did:key:isolated-test-agent", "Test agent", resources.outputResource, resources.responseResource, "{}");
  value(await publishFeedCard(output, card));
  return source;
}

const base: FeedCard = { cardId: "isolated-card", revision: 1, issuanceId: "issuance-1", kind: "ask", needsResponse: true, title: "Original question", body: "Original body", urgency: 1, createdAt: "2026-10-29T00:00:00Z" };

test("a connected agent's title, body and plain payload reach the feed without a one-tap link or a key, and a clean card is untouched", async () => {
  const clean = (await (await connectedAgent({ ...base, payload: { note: "plain" } })).load()).entries[0]!.state.card;
  expect(clean).toMatchObject({ title: "Original question", body: "Original body", payload: { note: "plain" } });

  const source = await connectedAgent({ ...base, title: `Tap ${TAP} now`, body: `Use ${KEY}, then (${TAP}).`, payload: { summary: `Approve at ${TAP}`, note: "plain" } });
  const { state } = (await source.load()).entries[0]!;
  const shown = JSON.stringify([state.card.title, state.card.body, state.card.payload]);
  expect(shown).not.toContain("openkey.so/a/");
  expect(shown).not.toContain("A".repeat(43));
  expect(shown).not.toContain("sk-ant-");
  expect(state.card.title).toBe("Tap [link] now");
  expect(state.card.payload).toMatchObject({ note: "plain" });
});

test("a typed card the guard refuses keeps its record as sent, so it stays unsupported", async () => {
  const record = { ...syntheticRecord("ask"), body: `Open ${TAP} to approve.` };
  const source = await connectedAgent({ ...base, payload: { sitrep: { version: 1, record } } });
  const { state } = (await source.load()).entries[0]!;
  expect(parseSitrepCardPayload(state.card.payload?.sitrep)).toBeNull();
  expect(JSON.stringify(state.card.title) + JSON.stringify(state.card.body)).not.toContain("openkey.so/a/");
});

test("an answer button's label loses a key or a one-tap link, and its id, which a saved answer is matched on, is kept", async () => {
  const source = await connectedAgent({ ...base, choices: [{ id: "go", label: `Use ${KEY}` }, { id: "tap", label: TAP }, { id: "hold", label: "Hold" }] });
  const { choices } = (await source.load()).entries[0]!.state.card;
  expect(choices).toEqual([{ id: "go", label: "Use [link removed]" }, { id: "tap", label: "[link removed]" }, { id: "hold", label: "Hold" }]);
});

test("payload.replies permits normal links while redacting real secrets, OpenKey one-tap links, and Share # fragments", async () => {
  const { redactedCard } = await import("./redactedCard");
  const fakeKey = `${"sk-live-"}secret1234567890abcdef`;
  const scrubbed = redactedCard({
    cardId: "reply-redaction",
    revision: 2,
    issuanceId: "iss-2",
    kind: "decision",
    needsResponse: true,
    title: "Check links",
    body: "See details.",
    urgency: 2,
    createdAt: "2026-12-10T10:00:00.000Z",
    choices: [{ id: "ok", label: "OK" }],
    payload: {
      replies: [
        {
          id: "r1",
          text: "Merged PR https://github.com/TinyCloudLabs/tinychat/pull/1069 and https://tinycloud.one/docs/feed#replies",
          at: "2026-12-10T10:05:00.000Z",
          replyTo: "c1",
          revisedCard: true,
        },
        {
          id: "r2",
          text: `Bad leak ${fakeKey}`,
          at: "2026-12-10T10:06:00.000Z",
        },
        {
          id: "r3",
          text: "Share https://share.tinycloud.one/doc/123#tc1=secretKeyFragment99 and https://share.tinycloud.one/doc/123#v=1&k=secretKeyFragment88",
          at: "2026-12-10T10:07:00.000Z",
        },
        {
          id: "r4",
          text: "One-tap https://openkey.so/a/aaaaaaaaaaaaaaaaaaaaaaaaaa#v=4&k=secretOneTapKey123 and https://openkey.example/approve?code=ONE-TAP-999",
          at: "2026-12-10T10:08:00.000Z",
        },
      ],
    },
  });
  const replies = scrubbed.payload?.replies as Array<{ text: string }>;
  expect(replies[0]!.text).toBe("Merged PR https://github.com/TinyCloudLabs/tinychat/pull/1069 and https://tinycloud.one/docs/feed#replies");
  expect(replies[1]!.text).not.toContain(fakeKey);
  expect(replies[2]!.text).not.toContain("secretKeyFragment99");
  expect(replies[2]!.text).not.toContain("secretKeyFragment88");
  expect(replies[3]!.text).not.toContain("secretOneTapKey123");
  expect(replies[3]!.text).not.toContain("ONE-TAP-999");
});

test("payload.replies, card body, and summary keep /device, /delegate, and OAuth/consent links intact while redacting real secrets and bearer URLs", async () => {
  const { redactedCard } = await import("./redactedCard");
  const { linkify, OfficerThreadMessageSchema, SamThreadMessageSchema } = await import("@tinyboilerplate/core/feed/sitrep");

  const allowedUrls = [
    "https://openkey.so/device",
    "https://openkey.so/delegate",
    "https://openkey.so/delegate?req=1",
    "https://openkey.so/oauth/consent?x=1",
    "https://secrets.tinycloud.xyz/request?name=A",
    "https://example.com/oauth2/authorize",
    "https://example.com/consent",
    "https://github.com/login/device",
    "https://github.com/TinyCloudLabs/tinychat/pull/1389",
    "https://tinycloud.one/docs#42",
  ];

  const fakeSuffix = "Zz9".repeat(8);
  const fakeJwt = [
    "eyJhbGciOiJIUzI1NiJ9",
    "eyJzdWIiOiJzeW50aGV0aWMifQ",
    "c2lnbmF0dXJlLXZhbHVlLTEyMw",
  ].join(".");
  const fakePem = [
    `${"-----"}BEGIN PRIVATE `,
    `KEY${"-----"}\nMII${"A".repeat(24)}\n${"-----"}END PRIVATE KEY${"-----"}`,
  ].join("");
  const fakeBearer = ["Bearer", "z".repeat(24)].join(" ");
  const fakeAssign = ["api", "_key", "=", "secretValue12345"].join("");
  const fakeSlackWebhook = `https://hooks.slack.com/services/T0000AAAA/B0000BBBB/${fakeSuffix}`;
  const fakeDiscordWebhook = `https://discord.com/api/webhooks/123456789012345678/${fakeSuffix}`;
  const fakeTelegramUrl = `https://api.telegram.org/bot123456789:${fakeSuffix}/sendMessage`;
  const fakeSignedGcsUrl = `https://storage.googleapis.com/bucket/object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=${"ab".repeat(16)}`;

  const replies = [
    ...allowedUrls.map((url, idx) => ({
      id: `allow-${idx}`,
      text: `Approve or inspect via ${url} when ready.`,
      at: `2026-12-17T10:${String(idx).padStart(2, "0")}:00.000Z`,
      replyTo: `c-${idx}`,
    })),
    {
      id: "mixed-consent-and-key",
      text: `Approve at https://openkey.so/delegate or https://openkey.so/device — leaked ${KEY}`,
      at: "2026-12-17T10:20:00.000Z",
      replyTo: "c-mix",
    },
    {
      id: "secret-jwt",
      text: `Token ${fakeJwt} exposed`,
      at: "2026-12-17T10:21:00.000Z",
    },
    {
      id: "secret-pem",
      text: fakePem,
      at: "2026-12-17T10:22:00.000Z",
    },
    {
      id: "secret-bearer",
      text: `Auth ${fakeBearer}`,
      at: "2026-12-17T10:23:00.000Z",
    },
    {
      id: "secret-assign",
      text: `Config ${fakeAssign}`,
      at: "2026-12-17T10:24:00.000Z",
    },
    {
      id: "secret-query-user-code",
      text: "Code https://openkey.so/delegate?user_code=ABCD-1234",
      at: "2026-12-17T10:25:00.000Z",
    },
    {
      id: "secret-query-access-token",
      text: "Callback https://example.com/cb?access_token=secret123",
      at: "2026-12-17T10:26:00.000Z",
    },
    {
      id: "secret-query-code",
      text: "Callback https://example.com/cb?code=abc123",
      at: "2026-12-17T10:27:00.000Z",
    },
    {
      id: "secret-one-tap",
      text: `Tap ${TAP}`,
      at: "2026-12-17T10:28:00.000Z",
    },
    {
      id: "secret-share-vp",
      text: "Share https://share.tinycloud.one/doc/123#v=2&p=secretPayload99",
      at: "2026-12-17T10:29:00.000Z",
    },
    {
      id: "secret-slack-webhook",
      text: `Webhook ${fakeSlackWebhook}`,
      at: "2026-12-17T10:30:00.000Z",
    },
    {
      id: "secret-discord-webhook",
      text: `Webhook ${fakeDiscordWebhook}`,
      at: "2026-12-17T10:31:00.000Z",
    },
    {
      id: "secret-telegram-bot",
      text: `Bot ${fakeTelegramUrl}`,
      at: "2026-12-17T10:32:00.000Z",
    },
    {
      id: "secret-gcs-signed",
      text: `Signed ${fakeSignedGcsUrl}`,
      at: "2026-12-17T10:33:00.000Z",
    },
  ];

  const scrubbed = redactedCard({
    cardId: "reply-consent-links",
    revision: 2,
    issuanceId: "iss-consent-2",
    kind: "decision",
    needsResponse: true,
    title: "Review consent links",
    body: "Open https://openkey.so/device or https://openkey.so/delegate?req=1 to continue.",
    urgency: 2,
    createdAt: "2026-12-17T10:00:00.000Z",
    choices: [{ id: "ok", label: "OK" }],
    payload: {
      summary: "Check https://openkey.so/device and https://openkey.so/delegate.",
      replies,
    },
  });

  expect(scrubbed.body).toBe("Open https://openkey.so/device or https://openkey.so/delegate?req=1 to continue.");
  expect(scrubbed.payload?.summary).toBe("Check https://openkey.so/device and https://openkey.so/delegate.");

  const outReplies = scrubbed.payload?.replies as Array<{ id: string; text: string }>;
  allowedUrls.forEach((url, idx) => {
    expect(outReplies[idx]!.text).toBe(`Approve or inspect via ${url} when ready.`);
    expect(outReplies[idx]!.text).not.toContain("[link removed]");
  });

  const byId = new Map(outReplies.map((r) => [r.id, r.text]));
  expect(byId.get("mixed-consent-and-key")).toBe("Approve at https://openkey.so/delegate or https://openkey.so/device — leaked [link removed]");
  expect(byId.get("secret-jwt")).toBe("Token [link removed] exposed");
  expect(byId.get("secret-pem")).not.toContain("BEGIN PRIVATE KEY");
  expect(byId.get("secret-pem")).toContain("[link removed]");
  expect(byId.get("secret-bearer")).toBe("Auth [link removed]");
  expect(byId.get("secret-assign")).toBe("Config [link removed]");
  expect(byId.get("secret-query-user-code")).toBe("Code [link removed]");
  expect(byId.get("secret-query-access-token")).toBe("Callback [link removed]");
  expect(byId.get("secret-query-code")).toBe("Callback [link removed]");
  expect(byId.get("secret-one-tap")).toBe("Tap [link removed]");
  expect(byId.get("secret-share-vp")).toBe("Share [link removed]");
  expect(byId.get("secret-slack-webhook")).toBe("Webhook [link removed]");
  expect(byId.get("secret-discord-webhook")).toBe("Webhook [link removed]");
  expect(byId.get("secret-telegram-bot")).toBe("Bot [link removed]");
  expect(byId.get("secret-gcs-signed")).toBe("Signed [link removed]");

  for (const allowedLink of ["https://openkey.so/device", "https://openkey.so/delegate?req=1"]) {
    const parts = linkify(`Open ${allowedLink} now.`);
    expect(parts.some((part) => "href" in part && part.href === allowedLink), allowedLink).toBe(true);
  }
  for (const blockedLink of [
    "https://openkey.so/delegate?user_code=ABCD-1234",
    TAP,
    "https://share.tinycloud.one/doc/123#tc1=secretKeyFragment99",
  ]) {
    const parts = linkify(`Open ${blockedLink} now.`);
    expect(parts.some((part) => "href" in part), blockedLink).toBe(false);
  }

  const threadBase = { kind: "ask" as const, id: "ask-1", at: "2026-12-17T10:00:00Z" };
  expect(SamThreadMessageSchema.safeParse({ ...threadBase, text: "Try https://openkey.so/device" }).success).toBe(true);
  expect(OfficerThreadMessageSchema.safeParse({ ...threadBase, from: "Ops", text: "See https://openkey.so/delegate?req=1" }).success).toBe(true);
  expect(OfficerThreadMessageSchema.safeParse({ ...threadBase, from: "Ops", text: "Code https://openkey.so/delegate?user_code=ABCD-1234" }).success).toBe(false);
  expect(OfficerThreadMessageSchema.safeParse({ ...threadBase, from: "Ops", text: `Tap ${TAP}` }).success).toBe(false);
  expect(SamThreadMessageSchema.safeParse({ ...threadBase, text: `Leak ${KEY}` }).success).toBe(false);
});

test("findSecrets and redactSecrets catch percent-encoded and HTML-entity URLs while keeping allowlisted OAuth/consent links intact", () => {
  const fakeSuffix = ["Xy8", "Ab2", "Cd4", "Ef6", "Gh8", "Jk0", "Lm2", "Np4"].join("");
  const encodedOneTap = `https://example.com/?next=${encodeURIComponent(TAP)}`;
  const encodedSlack = `https://example.com/?next=${encodeURIComponent(`https://hooks.slack.com/services/T0000AAAA/B0000BBBB/${fakeSuffix}`)}`;
  const encodedUserCode = "https://openkey.so/delegate?next=https%3A%2F%2Fopenkey.so%2Fdevice%3Fuser_code%3DABCD-1234";
  const entityUserCode = "https://openkey.so/device?x=1&amp;user_code&#61;ABCD-1234";
  const ptbDiscord = `https://ptb.discord.com/api/v10/webhooks/123456789012345678/${fakeSuffix}`;
  const legacyDiscord = `https://discordapp.com/api/webhooks/123456789012345678/${fakeSuffix}`;
  const telegramFile = `https://api.telegram.org/file/bot123456789:${fakeSuffix}/photo.jpg`;
  const gcsUpper = `https://storage.googleapis.com/bucket/obj?X-Goog-Signature=${"cd".repeat(16)}`;

  for (const probe of [encodedOneTap, encodedSlack, encodedUserCode, entityUserCode, ptbDiscord, legacyDiscord, telegramFile, gcsUpper]) {
    expect(findSecrets(probe).length, probe).toBeGreaterThan(0);
    const out = redactSecrets(`Check ${probe} now`);
    expect(findSecrets(out), probe).toEqual([]);
    expect(out, probe).toContain("[link removed]");
  }

  for (const allowed of [
    "https://openkey.so/oauth/consent?x=1&amp;y=2",
    "https://example.com/oauth2/authorize?client_id=abc&response_type=code&state=s&code_challenge=c",
    "https://openkey.so/device",
    "https://openkey.so/delegate?req=1",
    "https://secrets.tinycloud.xyz/request?name=A",
    "https://github.com/login/device",
  ]) {
    expect(findSecrets(allowed), allowed).toEqual([]);
    expect(redactSecrets(`Open ${allowed}`), allowed).toBe(`Open ${allowed}`);
  }

  expect(isHttpsUrl("https://example.com/path")).toBe(true);
  expect(isHttpsUrl("http://example.com/path")).toBe(false);
  expect(isHttpsUrl("javascript:alert(1)")).toBe(false);
  expect(isHttpsUrl("")).toBe(false);
});
