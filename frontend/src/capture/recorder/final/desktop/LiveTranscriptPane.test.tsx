import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { isContinuationLine, LiveTranscriptPane } from "./LiveTranscriptPane";
import { formatLiveTranscriptCopy, type LiveTranscriptSnapshot } from "./useLiveTranscript";

const sampleSnapshot: LiveTranscriptSnapshot = {
  recordingId: "rec-tstt",
  status: "live",
  provider: "Cohere Transcribe 2.0 Nano",
  reason: null,
  segments: [
    {
      id: "seg-1:0:w:1",
      channel: "remote",
      startMs: 2_000,
      endMs: 5_000,
      text: "First pause-separated line.",
    },
    {
      id: "seg-1:0:w:2",
      channel: "remote",
      startMs: 6_200,
      endMs: 9_000,
      text: "Second line from the same speaker.",
    },
    {
      id: "seg-1:0:w:3",
      channel: "remote",
      startMs: 42_000,
      endMs: 45_000,
      text: "New turn after a long gap.",
    },
    {
      id: "seg-1:1:w:4",
      channel: "mic",
      startMs: 46_000,
      endMs: 48_500,
      text: "Switching speakers starts a fresh header.",
    },
  ],
  partials: [
    {
      channel: "mic",
      startMs: 49_600,
      endMs: 51_200,
      text: "And a live partial continues smoothly",
    },
  ],
};

describe("LiveTranscriptPane pause-based lines and continuations", () => {
  test("isContinuationLine groups same-speaker gaps under 30 seconds", () => {
    expect(isContinuationLine("remote", 5_000, "remote", 6_200)).toBe(true);
    expect(isContinuationLine("remote", 5_000, "remote", 34_999)).toBe(true);
    expect(isContinuationLine("remote", 5_000, "remote", 35_000)).toBe(false);
    expect(isContinuationLine("remote", 5_000, "mic", 6_000)).toBe(false);
  });

  test("renders pause-separated rows with tight continuation grouping and a live caret", () => {
    const html = renderToStaticMarkup(
      <LiveTranscriptPane snapshot={sampleSnapshot} paused={false} />,
    );

    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-testid="desktop-live-transcript"');
    // The recorder bar names the model.
    expect(html).not.toContain("Cohere Transcribe 2.0 Nano");
    expect(html).toContain('class="nv-tr-caret"');
    expect(html).not.toContain("•••");

    const articles = html.match(/<article[^>]*>[\s\S]*?<\/article>/g) ?? [];
    expect(articles).toHaveLength(5);

    // Row 0: turn start (remote)
    expect(articles[0]).not.toContain('data-continuation="true"');
    expect(articles[0]).toContain(">Other<");
    expect(articles[0]).toContain(">0:02<");

    // Row 1: same-speaker continuation (< 30 s gap) omits repeated speaker label
    expect(articles[1]).toContain('data-continuation="true"');
    expect(articles[1]).not.toContain(">Other<");
    expect(articles[1]).toContain(">0:06<");

    // Row 2: same-speaker after 33 s gap starts a new turn header
    expect(articles[2]).not.toContain('data-continuation="true"');
    expect(articles[2]).toContain(">Other<");
    expect(articles[2]).toContain(">0:42<");

    // Row 3: speaker switch starts a new turn header
    expect(articles[3]).not.toContain('data-continuation="true"');
    expect(articles[3]).toContain(">Me<");
    expect(articles[3]).toContain(">0:46<");

    // Row 4: active partial continues same speaker smoothly with caret
    expect(articles[4]).toContain('data-partial="true"');
    expect(articles[4]).toContain('data-continuation="true"');
    expect(articles[4]).not.toContain(">Me<");
    expect(articles[4]).toContain("nv-tr-caret");
  });

  test("a long sentence stays in one bubble and a pause starts the next one", () => {
    const html = renderToStaticMarkup(
      <LiveTranscriptPane
        paused={false}
        snapshot={{
          ...sampleSnapshot,
          segments: [
            { id: "a", channel: "mic", startMs: 0, endMs: 15_480, text: "We looked at the numbers" },
            { id: "b", channel: "mic", startMs: 15_480, endMs: 20_000, text: "from the last quarter." },
            { id: "c", channel: "mic", startMs: 20_700, endMs: 23_000, text: "Next point" },
          ],
          partials: [{ channel: "mic", startMs: 23_000, endMs: 24_000, text: "is hiring" }],
        }}
      />,
    );
    const articles = html.match(/<article[^>]*>[\s\S]*?<\/article>/g) ?? [];
    expect(articles).toHaveLength(2);
    const text = (article: string | undefined) => article?.replace(/<[^>]*>/g, "");
    expect(text(articles[0])).toBe("Me0:00We looked at the numbers from the last quarter.");
    expect(text(articles[1])).toBe("0:20Next point is hiring");
    expect(articles[1]).not.toContain("data-partial");
  });

  test("a screen reader hears finished lines only", () => {
    const html = renderToStaticMarkup(
      <LiveTranscriptPane snapshot={sampleSnapshot} paused={false} />,
    );
    const articles = html.match(/<article[^>]*>/g) ?? [];
    expect(articles.map((article) => article.includes('aria-live="off"'))).toEqual([
      false, false, false, false, true,
    ]);
    expect(html).toContain('<span class="nv-tr-live" aria-live="off">');
  });

  test("formatLiveTranscriptCopy places each pause-separated segment on its own line", () => {
    expect(formatLiveTranscriptCopy(sampleSnapshot)).toBe(
      [
        "0:02  Other: First pause-separated line.",
        "0:06  Other: Second line from the same speaker.",
        "0:42  Other: New turn after a long gap.",
        "0:46  Me: Switching speakers starts a fresh header.",
        "0:49  Me: And a live partial continues smoothly",
      ].join("\n"),
    );
  });
});
