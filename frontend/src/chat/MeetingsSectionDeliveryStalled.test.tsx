// The Meetings list says so when new Notetaker transcripts cannot be saved to the owner's space because the server
// holds no transcript grant and this session cannot mint one; it adds nothing while delivery is healthy or the surface is dark.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { MeetingsView } from "./MeetingsSection";
import { applyListResult, initialMeetingsViewState, type MeetingsViewState } from "@/lib/connectors/meetingsView";

const noop = () => {};
const ready: MeetingsViewState = applyListResult(initialMeetingsViewState("tinycloud-transcriber"), {
  status: "ok",
  value: { source: "tinycloud-transcriber", meetings: [], nextCursor: null, hasMore: false },
});
const NOTICE = "Sign in again to save new Notetaker transcripts.";

function render(state: MeetingsViewState, deliveryStalled?: boolean): string {
  return renderToStaticMarkup(
    <MeetingsView
      state={state} connectorName="Notetaker" open={null} deliveryStalled={deliveryStalled}
      onRefresh={noop} onLoadMore={noop} onOpen={noop} onClose={noop}
    />,
  );
}

describe("Meetings list: transcript delivery stalled", () => {
  test("shows the sign-in notice only when delivery is stalled", () => {
    expect(render(ready, true)).toContain(NOTICE);
    expect(render(ready, false)).not.toContain(NOTICE);
    expect(render(ready)).not.toContain(NOTICE);
  });

  test("stays invisible when the surface is dark", () => {
    expect(render(applyListResult(initialMeetingsViewState("tinycloud-transcriber"), { status: "feature-dark" }), true)).toBe("");
  });
});
