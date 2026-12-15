// Local User Timing entries for the latest owner turn to produce text.
// No request, content, identifiers, wall-clock timestamps or persisted state.
export function measureReply(start: number, ready: number, sent: number): void {
  try {
    const first = performance.now();
    for (const [phase, from, to] of [
      ["access", start, ready],
      ["history", ready, sent],
      ["response", sent, first],
      ["first-text", start, first],
    ] as const) {
      const name = `tinycloud.chat.${phase}`;
      performance.clearMeasures(name);
      performance.measure(name, { start: from, end: to });
    }
  } catch {
    // Older webviews may lack User Timing Level 3. Never interrupt a reply.
  }
}
