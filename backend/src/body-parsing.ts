import express from "express";
import { isSiblingMeetingPath } from "./bots-service-routes.js";
import { isHostedPartPath } from "./routes/assemblyai-hosted.js";

/** Keep delegation acceptance unread until auth and cohort gating have passed. */
export function createApiBodyParser() {
  const parser = express.json({ limit: "1mb" });
  return ((req, res, next) => {
    if (
      // Any slash run: Express also routes `/api/delegations//` to the delegation POST handler.
      // The exo grant and Fireflies delegation POSTs are exempt for the same reason: each route-local parser sets the limit.
      (req.method === "POST" && (
        /^\/api\/delegations\/*$/i.test(req.path) ||
        /^\/api\/exo\/v1\/grant\/*$/i.test(req.path) ||
        /^\/api\/connectors\/fireflies\/delegation\/*$/i.test(req.path)
      )) ||
      req.path === "/api/nras-proxy" ||
      req.path.startsWith("/api/nras-proxy/") ||
      isHostedPartPath(req.path) ||
      // TrustBot's meeting reads verify a signature over the exact body bytes: the route reads them itself.
      (req.method === "POST" && (req.path.startsWith("/api/internal/bots/main/reads/") || isSiblingMeetingPath(req.originalUrl)))
    ) {
      next();
      return;
    }
    parser(req, res, next);
  }) satisfies express.RequestHandler;
}
