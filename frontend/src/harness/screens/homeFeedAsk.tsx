// An agent's page in the Feed with its ask box (TC-3130): Atlas's cards between the owner's asks (one Atlas received
// and answered, one it received, one only sent), then a connected agent with no cards, whose page is the box alone,
// the agent list with both, and an account with no cards at all whose Agents pill leads to its connected agent.
// All of it is invented for the harness; nothing here is anyone's real feed.
import type { FeedHandling, FeedSource } from "@tinycloud/sdk-services/feed";
import { AgentView } from "@/feed/AgentView";
import { FeedViewEntries } from "@/feed/FeedView";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import { ownerAskEntry, ownerAskRecords, type OwnerAsk } from "@/feed/ownerAsk";
import { FROZEN_NOW } from "../stubs";
import type { HarnessScreen } from "../screen";

const NOW = FROZEN_NOW;
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
function connection(sourceId: string, label: string): FeedSource {
  return {
    sourceId, agentDid: `did:key:harness-${sourceId}`, label,
    output: { spaceId: "harness-space", database: `xyz.tinycloud.tinychat/feed/feed_output_${sourceId}` },
    responses: { spaceId: "harness-space", database: `xyz.tinycloud.tinychat/feed/feed_responses_${sourceId}` },
  };
}
const ATLAS = connection("atlas", "Atlas");
const WREN = connection("wren", "Wren");
const keyOf = (source: FeedSource) => JSON.stringify([source.sourceId, source.label]);

function card(id: string, title: string, minutesAgo: number): HomeFeedEntry {
  return {
    source: ATLAS,
    state: { card: { cardId: id, revision: 1, issuanceId: `${id}-1`, kind: "progress", needsResponse: false, title, body: "", urgency: 1, createdAt: at(minutesAgo) },
      response: null, acknowledgement: null, outcome: null },
    view: { sourceId: ATLAS.sourceId, cardId: id, revision: 1, issuanceId: `${id}-1`, seenAt: at(minutesAgo) },
  };
}

function ask(text: string, minutesAgo: number, handled: { received?: number; done?: { minutesAgo: number; message: string } } = {}): HomeFeedEntry {
  const owned: OwnerAsk = { to: keyOf(ATLAS), text, askId: `harness-ask-${minutesAgo}`, createdAt: at(minutesAgo) };
  const { message } = ownerAskRecords(owned);
  const entry = ownerAskEntry(ATLAS, owned, { ...message, sequence: minutesAgo });
  const record = (phase: FeedHandling["phase"], when: number, detail?: Record<string, unknown>): FeedHandling => ({
    handlingId: `${phase}-${minutesAgo}`, responseId: owned.askId, cardId: message.cardId, revision: 1, issuanceId: owned.askId, phase, createdAt: at(when), ...(detail ? { detail } : {}),
  });
  entry.responseHandling = { [owned.askId]: {
    acknowledgement: handled.received !== undefined ? record("acknowledged", handled.received) : null,
    outcome: handled.done ? record("succeeded", handled.done.minutesAgo, { message: handled.done.message }) : null,
  } };
  return entry;
}

const ENTRIES = [card("backup", "Nightly backup finished: three spaces checked", 300), card("digest", "The weekly digest is ready", 95)];
const ASKS = [
  ask("Move Thursday's review to Friday morning and tell the design team", 240, { received: 239, done: { minutesAgo: 230, message: "Moved to Friday 10:00. The design team has the new invite." } }),
  ask("Find a quote for 200 printed programmes", 40, { received: 39 }),
  ask("Book the small room for the retro", 2),
];

/** The Feed's column, as Home lays it out around an agent's page. */
function AgentPage({ page }: { page: string }) {
  return <main className="min-h-dvh bg-background text-foreground">
    <div className="mx-auto w-full max-w-[672px] min-w-0 px-3 pb-8 pt-5 sm:px-6 lg:max-w-[760px] lg:px-8 lg:pt-10">
      <AgentView entries={ENTRIES} page={page} now={NOW} contextFor={() => undefined} author={(entry) => ({ name: entry.source.label })}
        agentKey={(entry) => keyOf(entry.source)} lineageKey={(entry) => entry.state.card.cardId} needsYou={() => false} unread={() => 0}
        asks={ASKS} connections={[ATLAS, WREN]} connectionKey={keyOf}
        onPage={() => {}} onOpenCard={() => {}} onAsk={async () => {}} />
    </div>
  </main>;
}

/** An account with no cards anywhere and Wren connected: the Agents pill is the way to Wren's page. */
function emptyAccount(): HomeFeedSource {
  const snapshot: HomeFeedSnapshot = { entries: [], settings: { defaultSelector: "needs-action" }, agents: [WREN] };
  return {
    async load() { return structuredClone(snapshot); },
    async saveResponse() { throw new Error("The harness saves nothing"); },
    async askAgent() { throw new Error("The harness sends nothing"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
}

export const homeFeedAskScreens: HarnessScreen[] = [
  { id: "home-feed-ask-agent", group: "homeFeedAsk", layout: "document", readyWhen: 'section[aria-label="Conversation with Atlas"] textarea', render: () => <AgentPage page={keyOf(ATLAS)} /> },
  { id: "home-feed-ask-no-cards", group: "homeFeedAsk", layout: "document", readyWhen: 'section[aria-label="Conversation with Wren"] textarea', render: () => <AgentPage page={keyOf(WREN)} /> },
  { id: "home-feed-ask-list", group: "homeFeedAsk", layout: "document", readyWhen: 'section[aria-label="Your agents"]', render: () => <AgentPage page="list" /> },
  { id: "home-feed-ask-empty-account", group: "homeFeedAsk", layout: "document", readyWhen: 'header button[aria-label^="Agents"]', render: () => <FeedViewEntries realEntries={[]} source={emptyAccount()} /> },
];
