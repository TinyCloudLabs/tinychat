import type { DelegatedAccess, SessionRenewal } from "@tinyboilerplate/server";

declare global {
  namespace Express {
    interface Request {
      user?: {
        address: string;
        /** Set only on a bearer the backend minted for a session restored through its renewal lease. */
        renewal?: SessionRenewal;
      };
      delegatedAccess?: DelegatedAccess;
    }
  }
}
