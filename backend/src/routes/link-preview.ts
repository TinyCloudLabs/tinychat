import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { fetchLinkPreview, LinkPreviewError, type LinkPreviewDeps } from "../services/link-preview.js";

export const LINK_PREVIEW_RATE_WINDOW_MS = 60_000;
export const LINK_PREVIEW_RATE_LIMIT = 30;

/**
 * Stands in for createLinkPreviewRouter() while the sanitizer behind it has input shapes that cost seconds of CPU.
 * It answers 503 without reading the body, so the reader shows its "Open in browser" fallback.
 */
export function createLinkPreviewUnavailableRouter() {
  const router = Router();
  router.post("/", (_req: Request, res: Response) => {
    res.status(503).json({ error: "link_preview_unavailable", message: "Preview unavailable." });
  });
  return router;
}

/**
 * Authenticated POST /api/link-preview endpoint.
 * Fetches public HTTPS HTML pages cleanly on behalf of Web clients when third-party
 * sites refuse iframe embedding (X-Frame-Options / frame-ancestors), returning sanitized
 * readable HTML with strict SSRF protection and zero forwarded caller credentials.
 */
export function createLinkPreviewRouter(deps?: LinkPreviewDeps) {
  const router = Router();

  const perSessionLimiter = rateLimit({
    windowMs: LINK_PREVIEW_RATE_WINDOW_MS,
    limit: LINK_PREVIEW_RATE_LIMIT,
    keyGenerator: (req: Request) => {
      const address = req.user?.address;
      return address ? `session:${address.toLowerCase()}` : "anonymous";
    },
    standardHeaders: false,
    legacyHeaders: false,
    handler: (_req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      res.status(429).json({
        error: "rate_limited",
        message: "Too many link preview requests. Try again shortly.",
      });
    },
  });

  router.post("/", perSessionLimiter, async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const body = req.body as { url?: unknown } | undefined;
    const rawUrl = typeof body?.url === "string" ? body.url : "";

    try {
      const preview = await fetchLinkPreview(rawUrl, deps);
      res.json(preview);
    } catch (error) {
      if (error instanceof LinkPreviewError) {
        res.status(error.statusCode).json({ error: error.code, message: error.message });
        return;
      }
      res.status(502).json({ error: "upstream_error", message: "Could not fetch page for preview." });
    }
  });

  return router;
}
