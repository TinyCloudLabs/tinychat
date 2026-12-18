import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE } from "@tinyboilerplate/client";
import { withDeadline } from "@/lib/abortTimeout";
import { getAppSessionStore } from "@/lib/androidSessionStore";

// Match the rendered owner to the current session on both sides of each request.
// Only the server picks the owner. Never persist or log private posts, drafts or rules.
function tokenFor(owner: string) {
  const session = getAppSessionStore();
  const address = session.getAddress();
  return address && owner.toLowerCase() === `did:pkh:eip155:1:${address.toLowerCase()}` ? session.getToken() : null;
}

const base = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;

export class PrivateFeedConflict extends Error {}

export function privateFeedRequest<Command, View>(
  resource: "feed-tasks" | "feed-posts",
  command: { parse(value: unknown): Command },
  view: { parse(value: unknown): View },
) {
  return (owner: string, parent: AbortSignal, change?: Command) => withDeadline(15_000, async signal => {
    const token = tokenFor(owner);
    if (!token || signal.aborted) return null;
    const response = await fetch(`${base.replace(/\/$/, "")}/api/bots/main/${resource}`, {
      method: change ? "PUT" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
        ...(change ? { "Content-Type": "application/json" } : {}),
      },
      body: change ? JSON.stringify(command.parse(change)) : undefined,
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (response.status === 404 || response.status === 401 || tokenFor(owner) !== token) return null;
    if (response.status === 409) throw new PrivateFeedConflict();
    if (!response.ok) throw new Error("private_feed_unavailable");
    const result = view.parse(await response.json());
    return tokenFor(owner) === token ? result : null;
  }, parent);
}
