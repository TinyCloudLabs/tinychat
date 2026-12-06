// Test double for the link preview worker: never answers, burning CPU like a pathological page would.
declare const self: { onmessage: (() => void) | null };

self.onmessage = () => {
  for (;;) {
    // Intentionally never yields.
  }
};
