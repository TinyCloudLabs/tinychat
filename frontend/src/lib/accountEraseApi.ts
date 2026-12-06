import type { SessionStore } from "@tinyboilerplate/client";
import { clearSessionAfterHandoff } from "./sessionSignedOut";

/** The server's one erase for the signed-in account. It takes no body: the account is the session's own. */
export const ACCOUNT_ERASE_PATH = "/api/account/erase";

const REQUEST_HEADER_NAME = "X-Requested-With";
const REQUEST_HEADER_VALUE = "XMLHttpRequest";

export type AccountEraseResult =
  /** Every item the server holds for this account is gone and read back as gone. */
  | { status: "complete" }
  /** The server recorded the erase and is retrying it; some item is not confirmed gone. */
  | { status: "pending" }
  | { status: "unauthenticated" }
  | { status: "offline" }
  | { status: "retryable"; httpStatus: number }
  | { status: "rejected"; httpStatus: number };

export interface AccountEraseClient {
  /** Idempotent: a second call after `complete` is `complete` again. */
  erase(): Promise<AccountEraseResult>;
}

export function createAccountEraseClient(
  backendUrl: string,
  config: { sessionStore: SessionStore; fetchImpl?: typeof fetch },
): AccountEraseClient {
  const { sessionStore } = config;
  const fetchImpl = config.fetchImpl ?? fetch.bind(globalThis);

  return {
    async erase() {
      const token = sessionStore.getToken();
      if (!token) return { status: "unauthenticated" };
      if (sessionStore.isExpired()) {
        await clearSessionAfterHandoff(sessionStore);
        return { status: "unauthenticated" };
      }
      let response: Response;
      try {
        response = await fetchImpl(`${backendUrl}${ACCOUNT_ERASE_PATH}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE },
        });
      } catch {
        return { status: "offline" };
      }
      if (response.status === 401) {
        await clearSessionAfterHandoff(sessionStore);
        return { status: "unauthenticated" };
      }
      if (response.status === 200 || response.status === 202) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          return { status: "rejected", httpStatus: response.status };
        }
        const status = (body as { status?: unknown } | null)?.status;
        // Only the server's own word `complete` on a 200 counts as done; anything else is not confirmed.
        if (response.status === 200 && status === "complete") return { status: "complete" };
        if (status === "pending" || status === "complete") return { status: "pending" };
        return { status: "rejected", httpStatus: response.status };
      }
      if (response.status === 429 || response.status >= 500) return { status: "retryable", httpStatus: response.status };
      return { status: "rejected", httpStatus: response.status };
    },
  };
}
