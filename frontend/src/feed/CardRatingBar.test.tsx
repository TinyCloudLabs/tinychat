import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { FeedResponse } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { CardDetails } from "./CardActions";
import { CardRatingBar, CardRatingController } from "./CardRatingBar";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { FeedCardRatingPayloadData } from "./cardRating";
import type { HeldAnswerOutcome, HomeFeedEntry, HomeFeedRatingOptions, HomeFeedSource } from "./feedStoreTypes";

let restoreDom: (() => void) | undefined;
const roots = new Set<{ root: Root; host: HTMLElement }>();

afterEach(async () => {
  for (const { root, host } of roots) {
    await act(async () => root.unmount());
    host.remove();
  }
  roots.clear();
  restoreDom?.();
  restoreDom = undefined;
});

function makeEntry(
  responses: FeedResponse[] = [],
  cardOverrides: Partial<HomeFeedEntry["state"]["card"]> = {},
): HomeFeedEntry {
  const card = {
    cardId: "card-ui-1",
    revision: 1,
    issuanceId: "issuance-ui-1",
    kind: "decision" as const,
    needsResponse: true,
    title: "Merge this PR?",
    body: "All checks passed.",
    choices: [{ id: "merge", label: "Merge" }],
    urgency: 1,
    createdAt: "2026-12-17T10:00:00Z",
    ...cardOverrides,
  };
  return {
    source: {
      sourceId: "agent-one",
      agentDid: "did:key:agent-one",
      label: "Naomi",
      output: { spaceId: "space-1", database: "xyz.tinycloud.tinychat/feed/feed_output_one" },
      responses: { spaceId: "space-1", database: "xyz.tinycloud.tinychat/feed/feed_responses_one" },
    },
    state: {
      card,
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-one", cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId },
    responses,
  };
}

function makeRatingResponse(
  data: FeedCardRatingPayloadData,
  sequence: number,
  responseId = `resp-${sequence}`,
): FeedResponse {
  const parts = [`Rating: ${data.vote}`];
  if (data.reason) parts[0] += ` [${data.reason}]`;
  if (data.note) parts[0] += `: ${data.note}`;
  return {
    responseId,
    cardId: "card-ui-1",
    revision: 1,
    issuanceId: "issuance-ui-1",
    kind: "message",
    text: parts[0]!,
    payloadType: "feed.rating",
    payloadVersion: 1,
    createdAt: `2026-12-17T10:0${sequence}:00Z`,
    sequence,
  };
}

function createFakeSource(options: {
  supported?: boolean;
  failWithHold?: boolean;
  failRefused?: boolean;
} = {}) {
  const calls: Array<{ rating: FeedCardRatingPayloadData; options?: HomeFeedRatingOptions }> = [];
  const heldIds = new Set<string>();
  let seq = 10;

  const source = {
    load: async () => ({ entries: [], settings: { defaultSelector: "needs-action" as const } }),
    saveResponse: async () => {
      throw new Error("unused");
    },
    markSeen: async () => {},
    snooze: async () => {},
    setDefaultSelector: async () => {},
    subscribe: () => () => {},
    ...(options.supported === false
      ? {}
      : {
          holdsAnswer(_entry: HomeFeedEntry, responseId: string) {
            return heldIds.has(responseId);
          },
          async sendCardRating(
            _entry: HomeFeedEntry,
            rating: FeedCardRatingPayloadData,
            opts?: HomeFeedRatingOptions,
          ): Promise<FeedResponse> {
            calls.push({ rating, options: opts });
            const responseId = opts?.responseId ?? `auto-${++seq}`;
            if (options.failWithHold) {
              heldIds.add(responseId);
              throw new Error("offline");
            }
            if (options.failRefused) {
              throw new Error("refused");
            }
            return makeRatingResponse(rating, ++seq, responseId);
          },
        }),
  } as unknown as HomeFeedSource;

  return {
    source,
    calls,
    heldIds,
    setRefuse: (next: boolean) => (options.failRefused = next),
    setHold: (next: boolean) => (options.failWithHold = next),
  };
}

function renderCardNode(
  entry: HomeFeedEntry,
  source: HomeFeedSource,
  props: { compactFooter?: boolean } = {},
) {
  return (
    <CardRatingController entry={entry} responses={entry.responses ?? []} source={source} compactFooter={props.compactFooter}>
      {({ rating, ratingBelow }) => (
        <CardDetails
          compactFooter={props.compactFooter}
          card={entry.state.card}
          agent={entry.source.label}
          publisher={entry.source}
          rating={rating}
          ratingBelow={ratingBelow}
          actions={<button type="button">Ask me later</button>}
        >
          <div>Facts</div>
        </CardDetails>
      )}
    </CardRatingController>
  );
}

async function mountCardHandle(
  entry: HomeFeedEntry,
  source: HomeFeedSource,
  props: { compactFooter?: boolean } = {},
) {
  restoreDom ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add({ root, host });
  await act(async () => {
    root.render(renderCardNode(entry, source, props));
  });
  return {
    host,
    async rerender(nextEntry: HomeFeedEntry, nextSource = source, nextProps = props) {
      await act(async () => {
        root.render(renderCardNode(nextEntry, nextSource, nextProps));
      });
    },
  };
}

async function mountCard(
  entry: HomeFeedEntry,
  source: HomeFeedSource,
  props: { compactFooter?: boolean } = {},
) {
  const { host } = await mountCardHandle(entry, source, props);
  return host;
}

async function settle(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function setInputText(input: HTMLInputElement, value: string) {
  if (document.activeElement !== input) input.focus();
  const setter = Object.getOwnPropertyDescriptor(input.constructor.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
}

function buttonNamed(host: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll("button")].find(
    (btn) => btn.textContent?.trim() === text || btn.getAttribute("aria-label") === text,
  );
}

describe("CardRatingBar & CardRatingTray", () => {
  test("omits rating controls cleanly on sample or non-backed cards without sendCardRating", async () => {
    const fake = createFakeSource({ supported: false });
    const host = await mountCard(makeEntry(), fake.source);
    expect(host.querySelector('[role="group"][aria-label="Rate this card"]')).toBeNull();
    expect(buttonNamed(host, "Mark good card")).toBeUndefined();
    expect(buttonNamed(host, "Mark bad card")).toBeUndefined();
  });

  test("groups [rating, details] in one ml-auto cluster and places ratingBelow between Card actions and Details drawer", async () => {
    const fake = createFakeSource();
    const host = await mountCard(makeEntry([makeRatingResponse({ vote: "down", reason: "too_technical" }, 1)]), fake.source);

    const actionsRow = host.querySelector('[aria-label="Card actions"]')!;
    const summary = host.querySelector('[data-rating-summary="down"]')!;
    expect(actionsRow).not.toBeNull();
    expect(summary).not.toBeNull();
    expect(actionsRow.nextElementSibling?.contains(summary)).toBe(true);

    const detailsBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Details"))!;
    const group = host.querySelector('[role="group"][aria-label="Rate this card"]')!;
    expect(group.parentElement).toBe(detailsBtn.parentElement);
    expect(detailsBtn.parentElement?.className).toContain("ml-auto");
    expect(detailsBtn.className).not.toContain("ml-auto");
  });

  test("compactFooter retains 44x44 phone touch target classes on thumbs", async () => {
    const fake = createFakeSource();
    const host = await mountCard(makeEntry(), fake.source, { compactFooter: true });
    const up = buttonNamed(host, "Mark good card")!;
    const down = buttonNamed(host, "Mark bad card")!;
    expect(up.className).toContain("min-h-11");
    expect(up.className).toContain("min-w-11");
    expect(down.className).toContain("min-h-11");
    expect(down.className).toContain("min-w-11");
  });

  test("upvote shows dismissible Add a note without losing upvote, and tapping active thumb clears", async () => {
    const fake = createFakeSource();
    const host = await mountCard(makeEntry(), fake.source);
    const up = buttonNamed(host, "Mark good card")!;
    expect(up.getAttribute("aria-pressed")).toBe("false");

    await act(async () => up.click());
    await settle();
    expect(up.getAttribute("aria-pressed")).toBe("true");
    expect(up.querySelector("svg")?.getAttribute("class")).toContain("fill-current");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.rating).toEqual({ vote: "up" });

    // Dismiss "Add a note" keeps upvote intact.
    const addNote = buttonNamed(host, "Add a note")!;
    expect(addNote).toBeDefined();
    await act(async () => buttonNamed(host, "Dismiss add a note")!.click());
    expect(buttonNamed(host, "Add a note")).toBeUndefined();
    expect(up.getAttribute("aria-pressed")).toBe("true");
    expect(fake.calls).toHaveLength(1);

    // Tapping active thumb clears vote with supersedesResponseId.
    await act(async () => up.click());
    await settle();
    expect(up.getAttribute("aria-pressed")).toBe("false");
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.rating.vote).toBe("clear");
    expect(fake.calls[1]!.rating.supersedesResponseId).toBe(fake.calls[0]!.options?.responseId);
  });

  test("downvote opens lazy tray without mobile focus steal, allows >280 typing with live counter, and saves chip+note", async () => {
    const fake = createFakeSource();
    const host = await mountCard(makeEntry(), fake.source);
    const down = buttonNamed(host, "Mark bad card")!;

    down.focus();
    await act(async () => down.click());
    await settle(10);

    // Immediate bare downvote write.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.rating).toEqual({ vote: "down" });

    const tray = host.querySelector('[data-rating-tray="open"]')!;
    expect(tray).not.toBeNull();

    // All 4 chips verbatim.
    for (const label of ["Didn't need me", "Too technical", "Missing info", "Wrong timing"]) {
      expect(buttonNamed(tray, label)).toBeDefined();
    }

    // Input must NOT auto-focus (keeps virtual keyboard closed on mobile) and must NOT have maxLength.
    const input = tray.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).not.toBe(input);
    expect(input.hasAttribute("maxlength")).toBe(false);

    // Typing 225 chars shows live counter; 281 chars disables Send and shows "280 characters max".
    await act(async () => setInputText(input, "a".repeat(225)));
    expect(tray.textContent).toContain("225 / 280");
    expect(buttonNamed(tray, "Send")!.disabled).toBe(false);

    await act(async () => setInputText(input, "a".repeat(281)));
    expect(tray.textContent).toContain("281 / 280");
    expect(tray.textContent).toContain("280 characters max");
    expect(buttonNamed(tray, "Send")!.disabled).toBe(true);

    // Bring back within limit, tap chip -> saves immediately with reason + note + supersedesResponseId and collapses.
    await act(async () => setInputText(input, "Should have auto-shipped"));
    await act(async () => buttonNamed(tray, "Didn't need me")!.click());
    await settle();

    expect(host.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.rating).toEqual({
      vote: "down",
      reason: "unnecessary_ask",
      note: "Should have auto-shipped",
      supersedesResponseId: fake.calls[0]!.options?.responseId,
    });
    expect(host.querySelector('[data-rating-summary="down"]')?.textContent).toContain("Marked bad · Didn't need me");
    expect(buttonNamed(host, "Edit")).toBeDefined();
  });

  test("reopening rated cards shows collapsed summaries without auto-expanding, and switching thumb closes tray", async () => {
    const fake = createFakeSource();
    const withReason = await mountCard(
      makeEntry([makeRatingResponse({ vote: "down", reason: "unnecessary_ask" }, 1)]),
      fake.source,
    );
    expect(withReason.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(withReason.querySelector('[data-rating-summary="down"]')?.textContent).toContain("Marked bad · Didn't need me");

    const withNoteOnly = await mountCard(
      makeEntry([makeRatingResponse({ vote: "down", note: "Needs summary" }, 1)]),
      fake.source,
    );
    expect(withNoteOnly.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(withNoteOnly.querySelector('[data-rating-summary="down"]')?.textContent).toContain("Marked bad · Note saved");

    const bareDown = await mountCard(makeEntry([makeRatingResponse({ vote: "down" }, 1)]), fake.source);
    expect(bareDown.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(bareDown.querySelector('[data-rating-summary="down"]')?.textContent).toContain("Marked bad");

    // Open tray via Edit, then switch to Mark good card -> tray closes and supersedesResponseId is sent.
    await act(async () => buttonNamed(bareDown, "Edit")!.click());
    await settle();
    expect(bareDown.querySelector('[data-rating-tray="open"]')).not.toBeNull();
    await act(async () => buttonNamed(bareDown, "Mark good card")!.click());
    await settle();
    expect(bareDown.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.rating).toEqual({ vote: "up", supersedesResponseId: "resp-1" });
  });

  test("CardRatingBar renders standalone prompt and omits cleanly when unsupported", async () => {
    restoreDom ??= installDom();
    const unsupported = createFakeSource({ supported: false });
    const emptyHost = document.createElement("div");
    document.body.append(emptyHost);
    const emptyRoot = createRoot(emptyHost);
    roots.add({ root: emptyRoot, host: emptyHost });
    await act(async () => emptyRoot.render(<CardRatingBar entry={makeEntry()} responses={[]} source={unsupported.source} />));
    expect(emptyHost.textContent).toBe("");

    const supported = createFakeSource();
    const barHost = document.createElement("div");
    document.body.append(barHost);
    const barRoot = createRoot(barHost);
    roots.add({ root: barRoot, host: barHost });
    await act(async () => barRoot.render(<CardRatingBar entry={makeEntry()} responses={[]} source={supported.source} />));
    expect(barHost.textContent).toContain("Was this card helpful?");
    await act(async () => buttonNamed(barHost, "Mark good card")!.click());
    await settle();
    expect(supported.calls).toHaveLength(1);
    expect(barHost.textContent).toContain("Add a note");
  });

  test("enforces 280-UTF-16-code-unit limit across form submit, chip taps, emoji, invisible chars, and upvote notes without truncation", async () => {
    const fake = createFakeSource();
    const host = await mountCard(makeEntry(), fake.source);
    await act(async () => buttonNamed(host, "Mark bad card")!.click());
    await settle(10);
    expect(fake.calls).toHaveLength(1);

    const tray = host.querySelector('[data-rating-tray="open"]')!;
    const input = tray.querySelector<HTMLInputElement>("input")!;
    const form = tray.querySelector<HTMLFormElement>("form")!;
    expect(input.hasAttribute("maxlength")).toBe(false);

    // 281 chars sets aria-invalid + aria-describedby and blocks Send, Enter/form submit, and chip-tap submission.
    await act(async () => setInputText(input, "a".repeat(281)));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = (input.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    expect(describedBy).toHaveLength(2);
    const describedTexts = describedBy.map((id) => tray.querySelector(`#${id}`)?.textContent);
    expect(describedTexts).toContain("280 characters max");
    expect(describedTexts).toContain("281 / 280");
    expect(tray.querySelector('[role="alert"]')?.textContent).toBe("280 characters max");
    expect(buttonNamed(tray, "Send")!.disabled).toBe(true);

    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(fake.calls).toHaveLength(1);

    const techChip = buttonNamed(tray, "Too technical")!;
    await act(async () => techChip.click());
    await settle();
    expect(techChip.getAttribute("aria-pressed")).toBe("true");
    expect(input.value).toBe("a".repeat(281));
    expect(host.querySelector('[data-rating-tray="open"]')).not.toBeNull();
    expect(fake.calls).toHaveLength(1);

    // Surrogate-pair emoji count by UTF-16 code units matching js-sdk: 141 emoji (282) blocked; 140 emoji (280) allowed.
    await act(async () => setInputText(input, "🔥".repeat(141)));
    expect(tray.textContent).toContain("282 / 280");
    expect(tray.textContent).toContain("280 characters max");
    expect(buttonNamed(tray, "Send")!.disabled).toBe(true);

    await act(async () => setInputText(input, "🔥".repeat(140)));
    expect(tray.textContent).toContain("280 / 280");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(buttonNamed(tray, "Send")!.disabled).toBe(false);

    // 280 normalized chars plus stripped invisible/bidi/C1 chars stays at 280 / 280 and submits without truncation.
    const exact280 = "x".repeat(280);
    await act(async () => setInputText(input, exact280 + "\u200b\u202e\u0085"));
    expect(tray.textContent).toContain("280 / 280");
    expect(buttonNamed(tray, "Send")!.disabled).toBe(false);
    await act(async () => buttonNamed(tray, "Send")!.click());
    await settle();
    expect(host.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.rating).toEqual({
      vote: "down",
      reason: "too_technical",
      note: exact280,
      supersedesResponseId: fake.calls[0]!.options?.responseId,
    });

    // Upvote Add a note tray also enforces the 280-char limit without truncation.
    const upHost = await mountCard(makeEntry(), fake.source);
    await act(async () => buttonNamed(upHost, "Mark good card")!.click());
    await settle();
    await act(async () => buttonNamed(upHost, "Add a note")!.click());
    await settle(10);
    const upTray = upHost.querySelector('[data-rating-tray="open"]')!;
    const upInput = upTray.querySelector<HTMLInputElement>("input")!;
    expect(upInput.hasAttribute("maxlength")).toBe(false);

    await act(async () => setInputText(upInput, "y".repeat(281)));
    expect(upInput.getAttribute("aria-invalid")).toBe("true");
    expect(upTray.textContent).toContain("281 / 280");
    expect(upTray.textContent).toContain("280 characters max");
    expect(buttonNamed(upTray, "Send")!.disabled).toBe(true);

    const up280 = "y".repeat(280);
    await act(async () => setInputText(upInput, up280));
    expect(buttonNamed(upTray, "Send")!.disabled).toBe(false);
    await act(async () => buttonNamed(upTray, "Send")!.click());
    await settle();
    expect(fake.calls).toHaveLength(4);
    expect(fake.calls[3]!.rating).toEqual({
      vote: "up",
      note: up280,
      supersedesResponseId: fake.calls[2]!.options?.responseId,
    });
  });

  test("shows inline held notice offline and reverts with Retry preserving responseId and createdAt on unheld refusal", async () => {
    const offline = createFakeSource({ failWithHold: true });
    const offlineHost = await mountCard(makeEntry(), offline.source);
    await act(async () => buttonNamed(offlineHost, "Mark good card")!.click());
    await settle();
    expect(buttonNamed(offlineHost, "Mark good card")!.getAttribute("aria-pressed")).toBe("true");
    expect(offlineHost.textContent).toContain("Saved on this device; will send when online");

    const refused = createFakeSource({ failRefused: true });
    const refusedHost = await mountCard(makeEntry(), refused.source);
    await act(async () => buttonNamed(refusedHost, "Mark good card")!.click());
    await settle();
    expect(buttonNamed(refusedHost, "Mark good card")!.getAttribute("aria-pressed")).toBe("false");
    expect(refusedHost.textContent).toContain("Couldn't save rating");

    // Retry reuses the same responseId and createdAt and succeeds when failure clears.
    refused.setRefuse(false);
    await act(async () => buttonNamed(refusedHost, "Retry")!.click());
    await settle();
    expect(refused.calls).toHaveLength(2);
    expect(refused.calls[0]!.options?.createdAt).toBeTruthy();
    expect(refused.calls[1]!.options?.responseId).toBe(refused.calls[0]!.options?.responseId);
    expect(refused.calls[1]!.options?.createdAt).toBe(refused.calls[0]!.options?.createdAt);
    expect(buttonNamed(refusedHost, "Mark good card")!.getAttribute("aria-pressed")).toBe("true");
    expect(refusedHost.textContent).not.toContain("Couldn't save rating");
  });

  test("SF-1A: held status clears once matching response arrives or a newer remote rating supersedes it", async () => {
    const fake1 = createFakeSource({ failWithHold: true });
    const handle1 = await mountCardHandle(makeEntry(), fake1.source);
    await act(async () => buttonNamed(handle1.host, "Mark good card")!.click());
    await settle();
    expect(handle1.host.textContent).toContain("Saved on this device; will send when online");

    const heldResponseId = fake1.calls[0]!.options!.responseId!;
    await handle1.rerender(makeEntry([makeRatingResponse({ vote: "up" }, 1, heldResponseId)]));
    expect(handle1.host.textContent).not.toContain("Saved on this device; will send when online");
    expect(buttonNamed(handle1.host, "Mark good card")!.getAttribute("aria-pressed")).toBe("true");

    // Remote supersession with higher sequence also clears held status.
    const fake2 = createFakeSource({ failWithHold: true });
    const handle2 = await mountCardHandle(
      makeEntry([makeRatingResponse({ vote: "up" }, 1, "initial-up")]),
      fake2.source,
    );
    await act(async () => buttonNamed(handle2.host, "Mark bad card")!.click());
    await settle();
    expect(handle2.host.textContent).toContain("Saved on this device; will send when online");

    await handle2.rerender(
      makeEntry([
        makeRatingResponse({ vote: "up" }, 1, "initial-up"),
        makeRatingResponse({ vote: "up", note: "Remote override" }, 2, "remote-override"),
      ]),
    );
    expect(handle2.host.textContent).not.toContain("Saved on this device; will send when online");
    expect(buttonNamed(handle2.host, "Mark good card")!.getAttribute("aria-pressed")).toBe("true");
    expect(handle2.host.querySelector('[data-rating-summary="up"]')?.textContent).toContain("Marked good · Note saved");
  });

  test("SF-1B: HomeFeedEntries refreshes when flushHeldAnswers replays only held ratings and clears held status", async () => {
    restoreDom ??= installDom();
    let loads = 0;
    let replayed = false;
    let heldId: string | undefined;
    const heldEntry = makeEntry([]);

    const source: HomeFeedSource = {
      async load() {
        loads += 1;
        return {
          entries: [
            makeEntry(
              replayed && heldId ? [makeRatingResponse({ vote: "up" }, 1, heldId)] : [],
            ),
          ],
          settings: { defaultSelector: "both" },
        };
      },
      cached: async () => null,
      async saveResponse() {
        throw new Error("unused");
      },
      holdsAnswer(_entry, responseId) {
        return !replayed && responseId === heldId;
      },
      async sendCardRating(_entry, _rating, options) {
        heldId = options?.responseId ?? "held-rating-1";
        throw new Error("offline");
      },
      async flushHeldAnswers(): Promise<HeldAnswerOutcome[]> {
        if (!heldId || replayed) return [];
        replayed = true;
        return [{ sourceId: heldEntry.source.sourceId, cardId: heldEntry.state.card.cardId, kind: "rating", outcome: "sent" }];
      },
      async markSeen() {},
      async snooze() {},
      async setDefaultSelector() {},
      subscribe() {
        return () => {};
      },
    };

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add({ root, host });
    await act(async () => {
      root.render(
        <MemoryRouter>
          <HomeFeedEntries source={source} />
        </MemoryRouter>,
      );
    });
    await settle();
    expect(loads).toBe(1);

    if (!buttonNamed(host, "Mark good card")) {
      const rowToggle = host.querySelector<HTMLButtonElement>('li[data-card-key] button[aria-expanded="false"]');
      expect(rowToggle).not.toBeNull();
      await act(async () => rowToggle!.click());
      await settle();
    }

    await act(async () => buttonNamed(host, "Mark good card")!.click());
    await settle();
    expect(host.textContent).toContain("Saved on this device; will send when online");

    // Going online replays the rating with kind: "rating" (no held answers); HomeFeedEntries must refresh without "Not sent" alerts.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await settle();
    expect(loads).toBe(2);
    expect(host.textContent).not.toContain("Saved on this device; will send when online");
    expect(host.textContent).not.toContain("Not sent");
    expect(buttonNamed(host, "Mark good card")!.getAttribute("aria-pressed")).toBe("true");
  });

  test("SF-2: unheld failure clears dirty tray/prompt state on both upvoted and unrated cards", async () => {
    // (a) Failed downvote on an already-upvoted card reverts to up without opening <Tray vote="up" />.
    const upFake = createFakeSource({ failRefused: true });
    const upHandle = await mountCardHandle(
      makeEntry([makeRatingResponse({ vote: "up" }, 1, "resp-up")]),
      upFake.source,
    );
    await act(async () => buttonNamed(upHandle.host, "Mark bad card")!.click());
    await settle(10);
    expect(buttonNamed(upHandle.host, "Mark good card")!.getAttribute("aria-pressed")).toBe("true");
    expect(buttonNamed(upHandle.host, "Mark bad card")!.getAttribute("aria-pressed")).toBe("false");
    expect(upHandle.host.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(upHandle.host.textContent).toContain("Couldn't save rating");

    // (b) Failed downvote on an unrated card resets trayOpen so a later remote rating stays collapsed.
    const unratedFake = createFakeSource({ failRefused: true });
    const unratedHandle = await mountCardHandle(makeEntry(), unratedFake.source);
    await act(async () => buttonNamed(unratedHandle.host, "Mark bad card")!.click());
    await settle(10);
    expect(unratedHandle.host.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(unratedHandle.host.textContent).toContain("Couldn't save rating");

    await unratedHandle.rerender(
      makeEntry([makeRatingResponse({ vote: "down", reason: "too_technical" }, 1, "remote-down")]),
    );
    expect(unratedHandle.host.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(unratedHandle.host.querySelector('[data-rating-summary="down"]')?.textContent).toContain(
      "Marked bad · Too technical",
    );
  });

  test("Soren polish: editing a saved rating allows clearing an existing note without enabling empty no-op sends", async () => {
    // Unchanged fresh tray still disables Send when empty or whitespace.
    const fake = createFakeSource();
    const freshHost = await mountCard(makeEntry(), fake.source);
    await act(async () => buttonNamed(freshHost, "Mark bad card")!.click());
    await settle(10);
    const freshTray = freshHost.querySelector('[data-rating-tray="open"]')!;
    expect(buttonNamed(freshTray, "Send")!.disabled).toBe(true);
    await act(async () => setInputText(freshTray.querySelector<HTMLInputElement>("input")!, "   "));
    expect(buttonNamed(freshTray, "Send")!.disabled).toBe(true);

    // Upvoted card with saved note: Edit disables Send while unchanged, enables Send when cleared to empty.
    const upHost = await mountCard(
      makeEntry([makeRatingResponse({ vote: "up", note: "Helpful summary" }, 1, "up-note-1")]),
      fake.source,
    );
    await act(async () => buttonNamed(upHost, "Edit")!.click());
    await settle(10);
    const upTray = upHost.querySelector('[data-rating-tray="open"]')!;
    const upInput = upTray.querySelector<HTMLInputElement>("input")!;
    expect(upInput.value).toBe("Helpful summary");
    expect(buttonNamed(upTray, "Send")!.disabled).toBe(true);

    await act(async () => setInputText(upInput, ""));
    expect(buttonNamed(upTray, "Send")!.disabled).toBe(false);
    await act(async () => buttonNamed(upTray, "Send")!.click());
    await settle();
    expect(upHost.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(fake.calls.at(-1)!.rating).toEqual({ vote: "up", supersedesResponseId: "up-note-1" });

    // Downvoted card with reason and saved note: clearing note keeps reason and clears note cleanly.
    const downHost = await mountCard(
      makeEntry([makeRatingResponse({ vote: "down", reason: "too_technical", note: "Dense jargon" }, 1, "down-note-1")]),
      fake.source,
    );
    await act(async () => buttonNamed(downHost, "Edit")!.click());
    await settle(10);
    const downTray = downHost.querySelector('[data-rating-tray="open"]')!;
    const downInput = downTray.querySelector<HTMLInputElement>("input")!;
    expect(buttonNamed(downTray, "Send")!.disabled).toBe(true);

    await act(async () => setInputText(downInput, "   "));
    expect(buttonNamed(downTray, "Send")!.disabled).toBe(false);
    await act(async () => buttonNamed(downTray, "Send")!.click());
    await settle();
    expect(downHost.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(fake.calls.at(-1)!.rating).toEqual({
      vote: "down",
      reason: "too_technical",
      supersedesResponseId: "down-note-1",
    });
  });

  test("Bobbie Nit 4: changing card revision resets optimistic, held/error status, and open tray", async () => {
    const fake = createFakeSource({ failWithHold: true });
    const handle = await mountCardHandle(makeEntry(), fake.source);
    await act(async () => buttonNamed(handle.host, "Mark bad card")!.click());
    await settle(10);
    expect(buttonNamed(handle.host, "Mark bad card")!.getAttribute("aria-pressed")).toBe("true");
    expect(handle.host.querySelector('[data-rating-tray="open"]')).not.toBeNull();
    expect(handle.host.textContent).toContain("Saved on this device; will send when online");

    await handle.rerender(
      makeEntry([], { revision: 2, issuanceId: "issuance-ui-2" }),
    );
    expect(buttonNamed(handle.host, "Mark bad card")!.getAttribute("aria-pressed")).toBe("false");
    expect(handle.host.querySelector('[data-rating-tray="open"]')).toBeNull();
    expect(handle.host.textContent).not.toContain("Saved on this device; will send when online");
  });
});
