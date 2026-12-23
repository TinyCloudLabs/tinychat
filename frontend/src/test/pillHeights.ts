import { act } from "react";

/**
 * Gives floating pills a height where nothing is laid out: replaces ResizeObserver, and `measure()` reports
 * `heightOf(element)` for every element still observed, as the browser does before it paints.
 */
export function installPillHeights(heightOf: (element: HTMLElement) => number) {
  const original = globalThis.ResizeObserver;
  const observed = new Map<ResizeObserver, { element: HTMLElement; callback: ResizeObserverCallback }>();
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(element: Element) {
      observed.set(this, { element: element as HTMLElement, callback: this.callback });
    }
    unobserve() {
      observed.delete(this);
    }
    disconnect() {
      observed.delete(this);
    }
  };
  return {
    observedCount: () => observed.size,
    async measure() {
      await act(async () => {
        for (const [observer, { element, callback }] of observed) {
          Object.defineProperty(element, "offsetHeight", { configurable: true, value: heightOf(element) });
          callback([], observer);
        }
      });
    },
    restore() {
      globalThis.ResizeObserver = original;
    },
  };
}
