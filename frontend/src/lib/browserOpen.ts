import { withDeadline } from "./abortTimeout";

export const BROWSER_OPEN_EVENT = "one:browser-open";
export type BrowserOpenState = "opening" | "opened" | "failed";
const pending = new Map<string, Promise<boolean>>();

/** Keep the gesture synchronous. Never put a sign-in URL or an IPC error in an event or log. */
export function requestBrowserOpen(url: string, open: () => unknown): Promise<boolean> {
  const existing = pending.get(url);
  if (existing) return existing;
  const target = window;
  const report = (detail: BrowserOpenState) => target.dispatchEvent(new target.CustomEvent(BROWSER_OPEN_EVENT, { detail }));
  report("opening");
  let result: unknown;
  try {
    result = open();
  } catch {
    report("failed");
    return Promise.resolve(false);
  }
  const request = withDeadline(15000, () => Promise.resolve(result)).then(
    () => { report("opened"); return true; },
    () => { report("failed"); return false; },
  ).finally(() => pending.delete(url));
  pending.set(url, request);
  return request;
}
