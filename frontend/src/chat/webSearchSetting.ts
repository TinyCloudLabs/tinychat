// Whether chat may search the web (TC-1441): off until the user turns it on in the composer. Kept in this device's
// storage per account, so another account on the same device starts with it off.
import { useCallback, useEffect, useState } from "react";

export const WEB_SEARCH_KEY_PREFIX = "tinychat:web-search:v1:";
const CHANGE_EVENT = "tinychat:web-search";
const ON = "on";

const keyFor = (account: string) => `${WEB_SEARCH_KEY_PREFIX}${account.toLowerCase()}`;

/** On only when this account turned it on on this device. */
export function readWebSearch(account: string | null | undefined): boolean {
  if (!account) return false;
  try {
    return window.localStorage.getItem(keyFor(account)) === ON;
  } catch {
    return false;
  }
}

export function saveWebSearch(account: string, on: boolean): void {
  try {
    if (on) window.localStorage.setItem(keyFor(account), ON);
    else window.localStorage.removeItem(keyFor(account));
  } catch { /* Storage full or disabled: the setting stays as it was. */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** The account's setting, following changes made elsewhere in this page and in other tabs. */
export function useWebSearch(account: string | null): [boolean, (on: boolean) => void] {
  const [, refresh] = useState(0);
  useEffect(() => {
    const changed = () => refresh((count) => count + 1);
    window.addEventListener(CHANGE_EVENT, changed);
    window.addEventListener("storage", changed);
    return () => {
      window.removeEventListener(CHANGE_EVENT, changed);
      window.removeEventListener("storage", changed);
    };
  }, []);
  const set = useCallback((on: boolean) => {
    if (account) saveWebSearch(account, on);
  }, [account]);
  return [readWebSearch(account), set];
}
