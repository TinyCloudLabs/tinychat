/**
 * Run work the first screen does not need once that screen has painted: on the
 * `exo:feed-first-paint` event, or once the browser is idle after a frame,
 * whichever comes first, and never later than `maxWaitMs`. Returns a cancel.
 */

export const FIRST_PAINT_EVENT = "exo:feed-first-paint";
const DEFAULT_MAX_WAIT_MS = 1_500;

interface IdleScope {
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: never) => void;
}

export function afterFirstPaint(
  run: () => void,
  { maxWaitMs = DEFAULT_MAX_WAIT_MS, scope = globalThis as unknown as IdleScope }: { maxWaitMs?: number; scope?: IdleScope } = {},
): () => void {
  let done = false;
  let frame: number | undefined;
  let idle: number | undefined;
  const cleanups: (() => void)[] = [];
  const cancel = () => {
    done = true;
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
  const fire = () => {
    if (done) return;
    cancel();
    run();
  };

  const cap = scope.setTimeout(fire, maxWaitMs);
  cleanups.push(() => scope.clearTimeout(cap as never));

  if (scope.addEventListener && scope.removeEventListener) {
    scope.addEventListener(FIRST_PAINT_EVENT, fire);
    cleanups.push(() => scope.removeEventListener?.(FIRST_PAINT_EVENT, fire));
  }

  const whenIdle = () => {
    if (done) return;
    if (scope.requestIdleCallback) {
      idle = scope.requestIdleCallback(fire, { timeout: maxWaitMs });
      cleanups.push(() => { if (idle !== undefined) scope.cancelIdleCallback?.(idle); });
    }
    // Without idle callbacks, the cap above runs it.
  };
  if (scope.requestAnimationFrame) {
    frame = scope.requestAnimationFrame(whenIdle);
    cleanups.push(() => { if (frame !== undefined) scope.cancelAnimationFrame?.(frame); });
  } else whenIdle();

  return cancel;
}
