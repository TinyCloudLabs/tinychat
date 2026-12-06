// Runs the HTML reader extraction off the main thread so a pathological page can be abandoned
// by terminating this worker instead of freezing the backend event loop.
import { extractReadablePreview } from "@tinyboilerplate/core/html-sanitizer";

declare const self: {
  onmessage: ((event: { data: { html: string; baseUrl: string } }) => void) | null;
  postMessage(message: unknown): void;
};

self.onmessage = (event) => {
  self.postMessage(extractReadablePreview(event.data.html, event.data.baseUrl));
};
