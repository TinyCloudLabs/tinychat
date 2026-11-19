import { AgentConversation, AgentList, agentThreads, type AgentThread } from "./AgentConversation";
import type { HomeFeedEntry } from "./feedStoreTypes";
import type { OwnerAsk } from "./ownerAsk";

type ThreadOptions = Parameters<typeof agentThreads>[1];
interface AgentViewProps extends Omit<ThreadOptions, "key"> {
  entries: HomeFeedEntry[];
  page: string;
  agentKey: ThreadOptions["key"];
  lineageKey: (entry: HomeFeedEntry) => string;
  now: number;
  onPage: (page: string | null) => void;
  onOpenCard: (entry: HomeFeedEntry) => void;
  /** Sends an ask to the agent; without it an agent's page has no ask box. */
  onAsk?: (agent: AgentThread, ask: OwnerAsk) => Promise<void>;
}

export function AgentView({ entries, page, contextFor, author, agentKey, lineageKey, needsYou, unread, asks, connections, connectionKey, now, onPage, onOpenCard, onAsk }: AgentViewProps) {
  const agents = agentThreads(entries.filter((entry) => !entries.some((other) => other !== entry && other.state.card.revision > entry.state.card.revision && lineageKey(other) === lineageKey(entry))), {
    contextFor, author, key: agentKey, needsYou, unread, asks, connections, connectionKey,
  });
  const agent = page !== "list" ? agents.find((thread) => thread.key === page) : undefined;
  return agent
    ? <AgentConversation agent={agent} onBack={() => onPage("list")} onOpenCard={onOpenCard} onAsk={onAsk} />
    : <AgentList agents={agents} now={now} onOpen={onPage} onBack={() => onPage(null)} />;
}
