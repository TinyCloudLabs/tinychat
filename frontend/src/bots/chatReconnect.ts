import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { BotChats } from "./useBotChat";

/** Called directly from the sign-in click. Only a successful login supplies a new client. */
export type ChatReconnect = (afterSignIn?: (client: TinyCloudWeb) => void) => void;

interface Unsent {
  owner: string;
  space: string;
  key: string;
  draft: string;
  paused: string[];
}

// No storage and no lookup by account alone. Only the newly verified client can
// consume the handoff. Closing the tab or a different login drops the text.
const handoffs = new WeakMap<TinyCloudWeb, Unsent>();

export function reconnectChat(reconnect: ChatReconnect, client: TinyCloudWeb | undefined, chats: BotChats, key: string) {
  const owner = client?.did;
  const space = client?.spaceId;
  if (!owner || !space) return reconnect();
  const { turn, followUps } = chats.get(key);
  const paused = followUps.map(item => item.text);
  let draft = chats.draft(key);
  if (turn?.error === "signed_out" && !turn.appReply && !turn.continuation && !turn.reply && turn.text) {
    if (draft || paused.length) paused.unshift(turn.text);
    else draft = turn.text;
  }
  if (!draft && !paused.length) return reconnect();
  reconnect(next => {
    if (next.did === owner && next.spaceId === space) handoffs.set(next, { owner, space, key, draft, paused });
  });
}

export function restoreChatDrafts(client: TinyCloudWeb, chats: BotChats) {
  const pending = handoffs.get(client);
  if (!pending) return;
  handoffs.delete(client);
  if (client.did !== pending.owner || client.spaceId !== pending.space) return;
  chats.restoreUnsent(pending.key, pending.draft, pending.paused);
}
