import type { NextFunction, Request, Response } from "express";
import { verifySessionClaims } from "@tinyboilerplate/server";

export interface AuthMiddlewareOptions {
  /**
   * TC-4416: refuses a session whose address was erased after the session was issued. `issuedAt` is the token's `iat` in Unix
   * seconds, or undefined when it carries none. Answered from memory: no storage read per request.
   */
  erased?: { sessionRefused(address: string, issuedAt: number | undefined): boolean };
}

export function createAuthMiddleware(privateKey: string, options: AuthMiddlewareOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

    if (!token) {
      res.set("X-TinyCloud-Session-Rejected", "1");
      res.status(401).json({ error: "missing_token", message: "Authorization header is required" });
      return;
    }

    try {
      const { address, renewal, issuedAt } = await verifySessionClaims(token, privateKey);
      if (options.erased?.sessionRefused(address, issuedAt)) throw new Error("session_erased");
      req.user = renewal ? { address, renewal } : { address };
      next();
    } catch {
      res.set("X-TinyCloud-Session-Rejected", "1");
      res.status(401).json({ error: "invalid_token", message: "Token verification failed" });
    }
  };
}
