import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE } from "@tinyboilerplate/client";
import { feedTaskCommand, feedTasksView, type FeedTaskCommand, type FeedTasksView } from "@tinyboilerplate/core";
import { withDeadline } from "@/lib/abortTimeout";
import { getAppSessionStore } from "@/lib/androidSessionStore";

export type FeedTasksRequest = (owner: string, signal: AbortSignal, change?: FeedTaskCommand) => Promise<FeedTasksView | null>;
const base = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;

// Compare the rendered owner with the current backend session before sending a draft and before showing a result.
// The server alone picks the owner from the token. Never persist or log task instructions or their answers here.
function tokenFor(owner: string) {
  const session = getAppSessionStore();
  const address = session.getAddress();
  return address && owner.toLowerCase() === `did:pkh:eip155:1:${address.toLowerCase()}` ? session.getToken() : null;
}

export const requestFeedTasks: FeedTasksRequest = (owner, parent, change) => withDeadline(15_000, async signal => {
  const token = tokenFor(owner);
  if (!token || signal.aborted) return null;
  const response = await fetch(`${base.replace(/\/$/, "")}/api/bots/main/feed-tasks`, {
    method: change ? "PUT" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
      ...(change ? { "Content-Type": "application/json" } : {}),
    },
    body: change ? JSON.stringify(feedTaskCommand.parse(change)) : undefined,
    cache: "no-store",
    signal,
  });
  if (response.status === 404 || response.status === 401 || tokenFor(owner) !== token) return null;
  if (!response.ok) throw new Error("feed_tasks_unavailable");
  const view = feedTasksView.parse(await response.json());
  return tokenFor(owner) === token ? view : null;
}, parent);
