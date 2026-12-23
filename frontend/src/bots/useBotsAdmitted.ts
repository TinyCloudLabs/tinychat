// Whether the backend lets this account use bots (TC-3325), decided as Home's ask box decides it (HomeAskBox.tsx):
// the status says bots are on for the account, and a read of Main's messages comes back. A failed check is tried
// again each minute. Null until the first answer; false for any account it says no to, and while signed out.
// An account this device saw admitted opens as admitted at once while both reads run side by side to confirm it.
import { useEffect, useState } from "react";

import { BotsError, type BotsApi } from "./botsApi";

const RETRY_MS = 60_000;
const ADMITTED_PREFIX = "tinychat:bots-admitted:v1:";

function isAuthFailure(error: unknown): boolean {
  if (error instanceof BotsError && error.code === "signed_out") return true;
  if (typeof error === "object" && error !== null && (error as { status?: unknown }).status === 401) return true;
  return false;
}

function rememberedAdmitted(account: string | undefined): boolean {
  if (!account) return false;
  try { return globalThis.localStorage?.getItem(`${ADMITTED_PREFIX}${account.toLowerCase()}`) === "1"; } catch { return false; }
}

function rememberAdmitted(account: string | undefined, admitted: boolean) {
  if (!account) return;
  try {
    const key = `${ADMITTED_PREFIX}${account.toLowerCase()}`;
    if (admitted) globalThis.localStorage?.setItem(key, "1");
    else globalThis.localStorage?.removeItem(key);
  } catch { /* Kept for this page only. */ }
}

/** Null `api`: signed out or not checked here; always false. `account` lets the last answer show while it is checked again. */
export function useBotsAdmitted(api: BotsApi | null, account?: string | null): boolean | null {
  const owner = account ?? undefined;
  const [admitted, setAdmitted] = useState<{ api: BotsApi; owner?: string; admitted: boolean } | null>(() =>
    api && rememberedAdmitted(owner) ? { api, owner, admitted: true } : null);
  useEffect(() => {
    if (!api) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (value: boolean) => {
      if (controller.signal.aborted) return;
      rememberAdmitted(owner, value);
      setAdmitted({ api, owner, admitted: value });
    };
    if (rememberedAdmitted(owner)) setAdmitted((current) => current?.api === api && current.owner === owner ? current : { api, owner, admitted: true });
    const check = async () => {
      try {
        // An account seen admitted before reads both at once; any other account never reads Main's messages first.
        const early = rememberedAdmitted(owner) ? api.listMainMessages(controller.signal) : undefined;
        early?.catch(() => {});
        if (!(await api.getBotsStatus(controller.signal)).enabled) {
          settle(false);
          return;
        }
        await (early ?? api.listMainMessages(controller.signal));
        settle(true);
      } catch (error) {
        if (controller.signal.aborted) return;
        // Keep previously admitted accounts open during transient errors; only explicit disabled/401/signed_out flips false.
        if (isAuthFailure(error) || !rememberedAdmitted(owner)) {
          settle(false);
        }
        timer = setTimeout(() => void check(), RETRY_MS);
      }
    };
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, owner]);
  if (!api) return false;
  return admitted?.api === api && admitted.owner === owner ? admitted.admitted : null;
}
