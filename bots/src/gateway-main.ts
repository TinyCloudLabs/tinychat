// Gateway process. Owns the shared egress volume: one directory per bot holding only that bot's socket, plus a
// control socket at the volume root that only the supervisor can reach (bots see their own directory alone).
//   PUT    /bots/<botId>  {"token": "<64 hex>", "owner": "<64 hex>"}  listen on the bot's socket and accept that
//                         token; `owner` is the id of its owner's Main (left out, the bot is its own owner)
//   DELETE /bots/<botId>                         stop listening and remove the directory
//   POST   /owners/<did>/erase  {"keys": [...]}  account erase: stop the owner's bots (Main, the sibling `keys`, Courier's)
//                         and delete their ledgers, tokens, sealed secrets and Courier state; {"outcome": "gone" | "failed"}
//   PUT    /bots/<botId>/web  {"mode", "hosts"}  the owner's web-access setting (applies from the bot's next call)
//   GET    /bots/<botId>/web                     {"available", "today": {"searches", "pages", "blocked"}}
//   POST   /bots/<botId>/web/addresses {"urls"}  page addresses the owner typed, which the bot may then read
//   PUT    /bots/<botId>/asks  {"enabled", "pending", "day", "today", "declined", "turn"?}  the owner's setting for questions and the
//                         supervisor's counts (applies from the bot's next call)
//   POST   /bots/<botId>/asks/drain              {"asks", "outside"}: the questions the bot has asked since the last drain, and
//                         whether outside text has reached its conversation (a web call)
//   PUT    /bots/<botId>/reads  {"areas", "owner"?, "conversation"}  the owner's read setting for Main (TrustBot) and the
//                         id of its conversation (applies from the bot's next call)
//   GET    /bots/<botId>/reads                   {"held"}: whether its current conversation holds owner data it read
//   PUT    /bots/<botId>/actions  {"keys"?, "pending", "day", "today", "final"}  for `propose_action`: the recipients Main may
//                         name this turn, the supervisor's counts and the proposals that are final
//   POST   /bots/<botId>/actions/drain           {"actions"}: the proposals the bot has made since the last drain
//   POST   /bots/<botId>/actions/spend {"id", "binding"}  204 once for an approval the gateway issued with that binding, else 409
//   POST|DELETE /bots/<botId>/turn              meter one supervisor turn, settling its model calls before logging
//   PUT|DELETE /bots/<botId>/secrets/<id>, POST /bots/<botId>/secrets/drain   secret requests (secret-routes.ts)

import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Server } from "bun";
import { gatewayAci } from "./aci";
import { ADMISSION_CONTROL_PATH, createAdmissionRelay, MAX_ADMISSION_BYTES } from "./bot-admission";
import { fileActionLedgerStore } from "./actions-desk";
import { parseActionsPush } from "./actions";
import { gatewayConfig, SECRET_ORIGINS } from "./config";
import { networkDeps } from "./fetch-net";
import { fileBudgetStore, fileOwnerStore, Gateway } from "./gateway";
import { fileHeldStore, MeetingDesk } from "./meeting-reads";
import { parseReadsPush } from "./reads";
import { isRecord } from "./guards";
import { egressPaths } from "./layout";
import { BOT_ID, isBotKey } from "./owner";
import { eraseFeedPosts, startFeedPosts } from "./feed-post-runtime";
import { eraseFeedTasks, feedTaskOwners, privateFeedWorker, startFeedTasks } from "./feed-task-runtime";
import { nodeSecretReader } from "./secret-node";
import { SECRET_POLL_BACKOFF_MS, startSecretPollLoop } from "./secret-grants";
import { secretRoute, SECRETS_ROUTE } from "./secret-routes";
import { startSecretGrantsWithStatus } from "./secret-start";
import { removeSealedFor } from "./secret-store";
import { ownerErase, OWNER_ERASE_ROUTE } from "./owner-erase";
import { eraseCourierFiles } from "./courier/erase";
import { addressKey, readableAddress } from "./web";
import { parseWebPolicy } from "./web-policy";
import { parseAsksPush } from "./asks";
import { startCourierGateway, type CourierGateway } from "./courier/runtime";
import { courierPeerHash } from "./courier/intake";
import { courierHost } from "./courier/host";
import { eraseMcpEventsFiles } from "./mcp-events/store";
import { startMcpEventsGateway, type McpEventsGateway } from "./mcp-events/runtime";

const { backendOrigin, backendCallSecret, ...cfg } = gatewayConfig(process.env);
const admit = createAdmissionRelay(backendOrigin, backendCallSecret);
// Attested whenever the model is TinyCloud's hosted one, with history on or off (TC-1441); receipts are kept for
// history only.
const aci = gatewayAci(cfg.upstream, { kind: cfg.inference?.kind, history: process.env.BOTS_HISTORY_ENABLED === "true" });

const secretStart = await startSecretGrantsWithStatus({ grantsDir: cfg.secretGrantsDir!, origins: SECRET_ORIGINS, reader: nodeSecretReader(SECRET_ORIGINS.node) });
const secrets = secretStart.grants;
const secretPoll = secrets ? startSecretPollLoop(secrets, { intervalsMs: SECRET_POLL_BACKOFF_MS }) : undefined;

// Budgets persist on the gateway's own volume. An unreadable budget file stops the start (fails closed) with one
// operator line naming the file and the recovery; the non-zero exit keeps Docker restarting it, each time logged.
function startGateway(): { gateway: Gateway; reads: MeetingDesk } {
  try {
    const reads = new MeetingDesk({
      backendOrigin, backendCallSecret, forwardRefusals: true,
      store: fileHeldStore(join(dirname(cfg.budgetFile), "held.json")),
    });
    return { gateway: new Gateway(cfg, {
      store: fileBudgetStore(cfg.budgetFile),
      ownerStore: cfg.ownersFile ? fileOwnerStore(cfg.ownersFile) : undefined,
      // Which conversations hold the owner's data, beside the budget file; an unreadable file stops the start.
      meetings: reads,
      privateFeed: feedPosts?.posts,
      mcpEvents: mcpEvents?.runtime,
      actionStore: fileActionLedgerStore(join(dirname(cfg.budgetFile), "actions.json")),
      verifiedFetch: aci ? (botId, url, init, archive) => aci.fetch(botId, url, init, archive) : undefined,
      secrets,
      secretNet: networkDeps,
    }), reads };
  } catch (error) {
    console.error(
      JSON.stringify({
        gateway: "refusing_to_start",
        reason: error instanceof Error ? error.message : "unknown",
        fix: "budget counters cannot be restored; see 'Budget file recovery' in bots/README.md",
      }),
    );
    process.exit(78);
  }
}
const feedOwners = feedTaskOwners(process.env);
let feedPosts: Awaited<ReturnType<typeof startFeedPosts>> | undefined;
if (feedOwners.size && aci && backendCallSecret) {
  try { feedPosts = await startFeedPosts(dirname(cfg.budgetFile), feedOwners); }
  catch { console.error(JSON.stringify({ gateway: "feed_posts", outcome: "unavailable" })); }
}
const mcpEventsEnabled = process.env.BOTS_MCP_EVENTS_ENABLED === "true";
let mcpEvents: McpEventsGateway | undefined;
if (mcpEventsEnabled) {
  try {
    mcpEvents = await startMcpEventsGateway({
      root: dirname(cfg.budgetFile),
      webhookBaseUrl: process.env.BOTS_MCP_WEBHOOK_BASE_URL,
    });
  } catch {
    console.error(JSON.stringify({ gateway: "mcp_events", outcome: "unavailable" }));
  }
}
const { gateway, reads } = startGateway();
let feedTasks: Awaited<ReturnType<typeof startFeedTasks>> | undefined;
if (feedOwners.size && aci && backendCallSecret) {
  try {
    feedTasks = await startFeedTasks(dirname(cfg.budgetFile), feedOwners, privateFeedWorker(gateway, reads));
  } catch {
    console.error(JSON.stringify({ gateway: "feed_tasks", outcome: "unavailable" }));
  }
}
let courier: CourierGateway | undefined;
if (process.env.BOTS_COURIER_ENABLED === "true") {
  // A malformed COURIER_HOST leaves the Courier unavailable from the start rather than failing each owner's call.
  try { courierHost(); courier = await startCourierGateway({ cfg, gateway, reads, env: process.env }); }
  catch { console.error(JSON.stringify({ gateway: "courier", peer: courierPeerHash(""), outcome: "unavailable" })); }
}
const listeners = new Map<string, Server<undefined>>();

// Registrations do not survive a restart; the supervisor registers again before every message. Stale sockets go,
// but each bot's directory stays: a running sandbox has it bind-mounted and will see the new socket appear in it.
rmSync(join(cfg.egressRoot, "control.sock"), { force: true });
for (const entry of readdirSync(cfg.egressRoot)) {
  if (BOT_ID.test(entry)) rmSync(egressPaths(cfg.egressRoot, entry).socketPath, { force: true });
}

function listen(botId: string): void {
  if (listeners.has(botId)) return;
  const { egressDir, socketPath } = egressPaths(cfg.egressRoot, botId);
  mkdirSync(egressDir, { recursive: true, mode: 0o755 });
  rmSync(socketPath, { force: true });
  const server = Bun.serve({
    unix: socketPath,
    maxRequestBodySize: cfg.maxBodyBytes,
    fetch(req, server) {
      // Until the request is accepted and its body read, Bun's default idle timeout (10 s without a byte) cuts slow
      // headers and bodies, and the gateway's own body deadline bounds the total. Only then can the response sit
      // quiet while the model thinks; the upstream total deadline bounds it instead.
      return gateway.handle(botId, req, () => server.timeout(req, 0));
    },
  });
  // The sandbox's file proxy connects as root; the directory, not the socket mode, keeps other bots out.
  chmodSync(socketPath, 0o666);
  listeners.set(botId, server);
}

function unlisten(botId: string): void {
  void listeners.get(botId)?.stop(true);
  listeners.delete(botId);
  gateway.dropToken(botId);
  rmSync(egressPaths(cfg.egressRoot, botId).egressDir, { recursive: true, force: true });
}

const control = Bun.serve({
  unix: join(cfg.egressRoot, "control.sock"),
  maxRequestBodySize: MAX_ADMISSION_BYTES,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/telemetry") {
      if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      return Response.json(
        gateway.telemetry({
          dstackSocketReachable: secretStart.dstackSocketReachable,
          secretsReady: secrets !== undefined,
          approvalRequesterDid: secretStart.approvalRequesterDid,
          courierEnabled: courier !== undefined,
        }),
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (pathname.startsWith("/feed-posts/")) {
      try {
        if (feedPosts) return await feedPosts.posts.control(req);
        const enrolled = feedOwners.has(decodeURIComponent(pathname.slice("/feed-posts/".length)));
        return new Response(null, { status: enrolled ? 503 : 404 });
      } catch { return new Response(null, { status: 503 }); }
    }
    if (pathname.startsWith("/feed-tasks/")) {
      try {
        if (feedTasks) return await feedTasks.scheduler.control(req);
        const enrolled = feedOwners.has(decodeURIComponent(pathname.replace(/^\/feed-tasks\/(?:v2\/)?/, "")));
        return new Response(null, { status: enrolled ? 503 : 404 });
      } catch { return new Response(null, { status: 503 }); }
    }
    if (pathname.startsWith("/courier/")) {
      try { return await courier?.control(req) ?? new Response(null, { status: 404 }); }
      catch { return new Response(null, { status: 503 }); }
    }
    if (mcpEventsEnabled && (pathname.startsWith("/mcp-events/") || pathname.startsWith("/mcp-events-webhook/"))) {
      try { return await mcpEvents?.runtime.control(req) ?? new Response(null, { status: 503 }); }
      catch { return new Response(null, { status: 503 }); }
    }
    const eraseMatch = OWNER_ERASE_ROUTE.exec(pathname);
    if (eraseMatch) {
      return ownerErase(req, eraseMatch, {
        gateway,
        unlisten,
        forgetReceipts: botId => void aci?.take(botId),
        eraseSealed: secrets ? undefined : botIds => removeSealedFor(cfg.secretGrantsDir!, botIds),
        erasePosts: owner => feedPosts ? feedPosts.posts.erase(owner) : eraseFeedPosts(dirname(cfg.budgetFile), owner),
        eraseTasks: owner => feedTasks ? feedTasks.scheduler.erase(owner) : eraseFeedTasks(dirname(cfg.budgetFile), owner),
        eraseMcpEvents: owner => mcpEvents ? mcpEvents.runtime.erase(owner) : eraseMcpEventsFiles(dirname(cfg.budgetFile), owner),
        eraseCourier: owner => courier ? courier.erase(owner) : eraseCourierFiles(dirname(cfg.budgetFile), owner),
      });
    }
    if (pathname === ADMISSION_CONTROL_PATH) return admit(req);
    const turnMatch = /^\/bots\/([0-9a-f]{64})\/turn$/.exec(pathname);
    if (turnMatch) {
      const botId = turnMatch[1]!;
      if (req.method === "POST") {
        const input: unknown = await req.json().catch(() => null);
        const feedPolicy = gateway.beginTurn(botId, isRecord(input) && input.fromOwner === true, isRecord(input) ? input.meetings : undefined);
        return Response.json({ feedPolicy });
      }
      if (req.method === "DELETE") void gateway.endTurn(botId);
      else return new Response(null, { status: 405 });
      return new Response(null, { status: 204 });
    }
    const receiptMatch = /^\/bots\/([0-9a-f]{64})\/receipts$/.exec(pathname);
    if (req.method === "GET" && receiptMatch) return Response.json(aci?.take(receiptMatch[1]!) ?? []);
    const readsMatch = /^\/bots\/([0-9a-f]{64})\/reads$/.exec(pathname);
    if (readsMatch) {
      if (req.method === "GET") return Response.json({ held: gateway.readsHeld(readsMatch[1]!) });
      if (req.method !== "PUT") return new Response(null, { status: 405 });
      const push = parseReadsPush(await req.json().catch(() => null));
      if (!push || !gateway.setReads(readsMatch[1]!, push)) return new Response(null, { status: 400 });
      return new Response(null, { status: 204 });
    }

    const offersMatch = /^\/bots\/([0-9a-f]{64})\/offers\/drain$/.exec(pathname);
    if (offersMatch) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      return Response.json({ offers: gateway.drainOffers(offersMatch[1]!) });
    }
    const secretExecuteMatch = /^\/bots\/([0-9a-f]{64})\/secrets\/execute$/.exec(pathname);
    if (secretExecuteMatch) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const input: unknown = await req.json().catch(() => null);
      if (!isRecord(input)) return new Response(null, { status: 400 });
      return Response.json(await gateway.executeApprovedSecretCall(secretExecuteMatch[1]!, input));
    }
    const secretMatch = SECRETS_ROUTE.exec(pathname);
    if (secretMatch) return secretRoute(req, secretMatch[1]!, secretMatch[2]!, secrets, botId => gateway.ownerOf(botId));
    const asksMatch = /^\/bots\/([0-9a-f]{64})\/asks(\/drain)?$/.exec(pathname);
    if (asksMatch) {
      const asksBot = asksMatch[1]!;
      if (asksMatch[2] && req.method === "POST") return Response.json({ asks: gateway.drainAsks(asksBot), outside: gateway.asksOutside(asksBot) });
      if (!asksMatch[2] && req.method === "PUT") {
        const push = parseAsksPush(await req.json().catch(() => null));
        if (!push) return new Response(null, { status: 400 });
        gateway.setAsks(asksBot, push);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    }
    const actionsMatch = /^\/bots\/([0-9a-f]{64})\/actions(\/drain|\/spend)?$/.exec(pathname);
    if (actionsMatch) {
      const actionsBot = actionsMatch[1]!;
      if (actionsMatch[2] === "/drain" && req.method === "POST") return Response.json({ actions: gateway.drainActions(actionsBot) });
      if (actionsMatch[2] === "/spend" && req.method === "POST") {
        const input: unknown = await req.json().catch(() => null);
        if (!isRecord(input) || typeof input.id !== "string" || typeof input.binding !== "string") return new Response(null, { status: 400 });
        return new Response(null, { status: gateway.spendAction(actionsBot, input.id, input.binding) ? 204 : 409 });
      }
      if (!actionsMatch[2] && req.method === "PUT") {
        const push = parseActionsPush(await req.json().catch(() => null));
        if (!push) return new Response(null, { status: 400 });
        gateway.setActions(actionsBot, push);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    }
    const webMatch = /^\/bots\/([0-9a-f]{64})\/web(\/addresses)?$/.exec(pathname);
    if (webMatch) {
      const webBot = webMatch[1]!;
      if (!webMatch[2] && req.method === "GET") return Response.json({ available: gateway.webAvailable, today: gateway.webUsage(webBot) });
      const input: unknown = await req.json().catch(() => null);
      if (!webMatch[2] && req.method === "PUT") {
        const policy = parseWebPolicy(input);
        if (!policy) return new Response(null, { status: 400 });
        gateway.setWebPolicy(webBot, policy);
        return new Response(null, { status: 204 });
      }
      if (webMatch[2] && req.method === "POST") {
        const urls = isRecord(input) && Array.isArray(input.urls) ? input.urls.slice(0, 50) : undefined;
        if (!urls) return new Response(null, { status: 400 });
        const keys = urls.flatMap(url => {
          const readable = readableAddress(url);
          const key = readable && addressKey(readable.href);
          return key ? [key] : [];
        });
        gateway.learnAddresses(webBot, keys);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    }
    const match = /^\/bots\/([0-9a-f]{64})$/.exec(pathname);
    if (!match) return new Response(null, { status: 404 });
    const botId = match[1]!;
    if (req.method === "DELETE") {
      unlisten(botId);
      return new Response(null, { status: 204 });
    }
    if (req.method !== "PUT") return new Response(null, { status: 405 });
    const body: unknown = await req.json().catch(() => null);
    if (!isRecord(body) || typeof body.token !== "string" || !/^[0-9a-f]{64}$/.test(body.token)
      || (body.botKey !== undefined && (typeof body.botKey !== "string" || !isBotKey(body.botKey)))
      || (body.owner !== undefined && (typeof body.owner !== "string" || !BOT_ID.test(body.owner)))) {
      return new Response(null, { status: 400 });
    }
    listen(botId);
    gateway.setToken(botId, body.token, body.owner as string | undefined, body.botKey as string | undefined);
    return new Response(null, { status: 204 });
  },
});

console.log(JSON.stringify({ gateway: "listening", models: cfg.models }));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    secretPoll?.stop();
    feedPosts?.stop();
    feedTasks?.stop();
    courier?.stop();
    void mcpEvents?.stop();
    for (const botId of [...listeners.keys()]) unlisten(botId);
    void control.stop(true);
    process.exit(0);
  });
}
