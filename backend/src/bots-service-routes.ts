// The backend routes a bots service may call with its signed credential (bots-signed-call.ts, `to-backend`). A
// request carrying that credential to any other route is refused here, before any router runs. Each entry is an
// exact method and path, with no query. Private bot meeting routes also take one canonical bot key.
// The never-list in bots/src/tool-policy.ts names what none may reach.
// Details: TC-3795

import express, { type Router } from "express";

export const BOTS_SERVICE_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  // Sibling admission: may one of the owner's bots message another (bots/src/bot-admission.ts).
  { method: "POST", path: "/api/internal/bots/admit" },
  // TrustBot's meeting tools, one route each (routes/trustbot-reads.ts).
  { method: "POST", path: "/api/internal/bots/main/reads/tinycloud_find_meetings" },
  { method: "POST", path: "/api/internal/bots/main/reads/tinycloud_read_meeting" },
  { method: "POST", path: "/api/internal/bots/main/reads/tinycloud_search_transcripts" },
  { method: "POST", path: "/api/internal/bots/main/reads/tinycloud_list_meeting_actions" },
  { method: "POST", path: "/api/internal/bots/main/reads/audit/refusal" },
  // TrustBot's feed and chat tools, one route each (routes/trustbot-reads.ts).
  { method: "POST", path: "/api/internal/bots/main/reads/list_feed_cards" },
  { method: "POST", path: "/api/internal/bots/main/reads/read_card" },
  { method: "POST", path: "/api/internal/bots/main/reads/list_chats" },
  { method: "POST", path: "/api/internal/bots/main/reads/read_chat" },
  // TrustBot's vault file tools, one route each (routes/trustbot-reads.ts).
  { method: "POST", path: "/api/internal/bots/main/reads/list_vault_files" },
  { method: "POST", path: "/api/internal/bots/main/reads/read_vault_file" },
  // TrustBot's Telegram tools, one route each (routes/trustbot-reads.ts).
  { method: "POST", path: "/api/internal/bots/main/reads/list_telegram_chats" },
  { method: "POST", path: "/api/internal/bots/main/reads/read_telegram_chat" },
  // The owner's enabled read areas and denied chats, for Courier (bots/src/courier/denied-chats.ts).
  { method: "POST", path: "/api/internal/bots/main/reads/read_status" },
];

/** The bots service's scheme (SIGNED_SCHEME), in any case: HTTP schemes are case-insensitive. */
const BOTS_SERVICE_SCHEME = /^\s*tinycloud-signed(\s|$)/i;

/** No query, trailing slash, encoded key or non-meeting tool. The router also checks the signed bot key. */
export function isSiblingMeetingPath(url: string): boolean {
  return /^\/api\/internal\/bots\/[0-9a-f]{32}\/reads\/tinycloud_(?:find_meetings|read_meeting|search_transcripts|list_meeting_actions)$/.test(url);
}

export function botsServiceRouteAllowed(method: string, url: string): boolean {
  if (method === "POST" && isSiblingMeetingPath(url)) return true;
  return BOTS_SERVICE_ROUTES.some(route => route.method === method && route.path === url);
}

/** Mounted at the app root, ahead of every other route: passes everything but a bots service call off the list. */
export function createBotsServiceGuardRouter(): Router {
  const router = express.Router();
  router.use((req, res, next) => {
    const authorization = req.headers.authorization;
    if (authorization === undefined || !BOTS_SERVICE_SCHEME.test(authorization) || botsServiceRouteAllowed(req.method, req.originalUrl)) {
      next();
      return;
    }
    res.status(403).json({ error: "forbidden" });
  });
  return router;
}
