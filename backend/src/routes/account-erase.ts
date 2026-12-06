import { Router, type RequestHandler } from "express";
import type { EraseOutcome } from "../services/erase-address.js";

export const ACCOUNT_ERASE_PATH = "/api/account/erase";

/**
 * TC-4416: `POST /api/account/erase`. Erases every server-held item of the SESSION's address: the address comes from the
 * verified session only, never from the body or the query, so a caller can erase nothing but its own account.
 *
 *  - 200 `{status: "complete", steps}`: the read-back is clean and the Google revoke is confirmed.
 *  - 202 `{status: "pending", steps}`: something remains (the step list says which); the server keeps retrying.
 *  - 503 `{error: "erase_unavailable"}`: nothing could be recorded; nothing was removed.
 *
 * Mount BEHIND the session middleware only, and behind global CSRF and the `accountErase` rate-limit bucket.
 */
export function createAccountEraseRouter(options: {
  authMiddleware: RequestHandler;
  erase: { eraseAddress(address: string): Promise<EraseOutcome> };
}): Router {
  const router = Router();
  router.post("/", options.authMiddleware, async (req, res) => {
    const address = req.user?.address;
    if (!address) {
      res.status(401).json({ error: "invalid_token" });
      return;
    }
    try {
      const outcome = await options.erase.eraseAddress(address);
      res.status(outcome.status === "complete" ? 200 : 202).json({ status: outcome.status, steps: outcome.steps });
    } catch {
      console.warn("[erase] request_failed");
      res.status(503).json({ error: "erase_unavailable" });
    }
  });
  return router;
}
