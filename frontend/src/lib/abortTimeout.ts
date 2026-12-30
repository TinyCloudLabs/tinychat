/**
 * Run `run` with a signal that aborts after `ms`. Built on setTimeout because iOS 15
 * WKWebView and Safari before 16 have no AbortSignal.timeout.
 */
export function withAbortTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ms);
  return run(controller.signal).finally(() => clearTimeout(timeout));
}

/**
 * A call passed its deadline. Named `TimeoutError` like `AbortSignal.timeout`'s reason, so the
 * restore classifier (`isTransientRestoreError`) reads it as "couldn't reach", never as a verdict.
 */
export class DeadlineExceededError extends Error {
  constructor(readonly ms: number) {
    super(`No response within ${ms}ms (timed out)`);
    this.name = "TimeoutError";
  }
}

export interface DeadlineSignal {
  signal: AbortSignal;
  /** Stop the deadline (the call answered) and unhook the parent signal. Safe to call twice. */
  clear(): void;
}

/**
 * A signal that aborts after `ms` with a DeadlineExceededError, or as soon as `parent` aborts
 * (with the parent's reason). No AbortSignal.any / AbortSignal.timeout: older WebKit lacks both.
 */
export function deadlineSignal(ms: number, parent?: AbortSignal): DeadlineSignal {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent?.aborted) controller.abort(parent.reason);
  else parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DeadlineExceededError(ms)), ms);
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/** Stop waiting for a read without letting a late answer reach its caller. Never use for writes. */
export async function readUntilCancelled<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw signal.reason;
  // Executor form for WebViews without Promise.withResolvers.
  let onAbort = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const work = Promise.resolve().then(() => {
    if (signal.aborted) throw signal.reason;
    return read();
  });
  work.catch(() => {});
  cancelled.catch(() => {});
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Run `run` under a deadline. The signal cancels the request when the callee honours it, and the
 * call is ALSO raced against the deadline, so a callee that ignores its signal still settles:
 * it rejects with DeadlineExceededError after `ms`, or with `parent`'s reason when that aborts first.
 */
export function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const deadline = deadlineSignal(ms, parent);
  const { signal } = deadline;
  let onAbort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // The race may settle on `stopped`; the callee's own late rejection must not surface as unhandled.
  const work = Promise.resolve().then(() => run(signal));
  work.catch(() => {});
  stopped.catch(() => {});
  return Promise.race([work, stopped]).finally(() => {
    deadline.clear();
    signal.removeEventListener("abort", onAbort);
  });
}
