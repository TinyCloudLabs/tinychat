import type { Page, Request } from "playwright";

export interface ScreenReadyContext {
  screenId: string;
  viewportId: string;
  theme: string;
  pageErrors: readonly string[];
  inFlightRequestUrls: () => string[];
}

export function trackInFlightRequestUrls(page: Page) {
  const requests = new Map<Request, string>();
  const onRequest = (request: Request) => requests.set(request, request.url());
  const onDone = (request: Request) => requests.delete(request);
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);

  return {
    urls: () => [...new Set(requests.values())].sort(),
    dispose: () => {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
    },
  };
}

function screenReadinessError(context: ScreenReadyContext, reason: string, cause: unknown): Error {
  const pageErrors = context.pageErrors.join("; ") || "no page errors";
  const requestUrls = context.inFlightRequestUrls();
  const inFlight = requestUrls.length ? requestUrls.join(", ") : "none";
  return new Error(
    `${context.screenId} at ${context.viewportId}/${context.theme} ${reason}: ${pageErrors}; in-flight requests: ${inFlight}`,
    { cause },
  );
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Waits for the harness to report ready. Resolves true when the screen's
 * readyWhen matched, false when the harness readiness cap fired first (the
 * caller records the cap hit and still captures). Rejects if never ready.
 */
export async function waitForScreenReady(page: Page, context: ScreenReadyContext, timeoutMs = 20_000): Promise<boolean> {
  try {
    const handle = await page.waitForFunction(
      () => {
        const exo = (window as Window & { exoUi?: { ready: boolean; readyWhenMatched?: boolean } }).exoUi;
        return exo?.ready === true ? { readyWhenMatched: exo.readyWhenMatched === true } : false;
      },
      undefined,
      { timeout: timeoutMs },
    );
    try {
      const value = await withTimeout(
        handle.jsonValue() as Promise<{ readyWhenMatched: boolean }>,
        timeoutMs,
        `${context.screenId} readiness value`,
      );
      return value.readyWhenMatched === true;
    } finally {
      await handle.dispose().catch(() => {});
    }
  } catch (error) {
    throw screenReadinessError(context, "never became ready", error);
  }
}
