// A bot's conversation, kept sealed on this device (lib/localFirst/localCache.ts) so opening the bot shows it at once
// while the service's own copy loads. The service's copy always replaces it. Signing out destroys it.
import { accountCacheKey, deleteLocal, forgetProjection, readLocalPrefetched, rememberProjection, writeLocal } from "@/lib/localFirst/localCache";
import type { BotConversation } from "./botChatApi";
import type { BotMessage } from "./botsApi";

const KIND = "bot-chat";
/** The latest messages are enough to open on; earlier ones come with the load that follows. */
const MAX_MESSAGES = 200;
/** The owner's message of a turn finished on this device, until a load brings the service's id for it. */
const TURN_PREFIX = "turn-";

export interface ConversationCopy {
  read(): Promise<BotConversation | null>;
  write(conversation: BotConversation): void;
}

export const turnMessageId = (replyId: string) => `${TURN_PREFIX}${replyId}`;

export function conversationCopy(account: string, bot: string): ConversationCopy {
  const key = accountCacheKey(account, KIND, bot);
  return {
    async read() {
      const value = (await readLocalPrefetched<BotConversation>(key))?.value;
      return value && Array.isArray(value.messages) && Array.isArray(value.activity) ? value : null;
    },
    write({ messages, activity }) {
      const kept = messages.filter((message) => !message.unreadableHistory).slice(-MAX_MESSAGES);
      if (!kept.length) {
        if (bot === "main") forgetProjection("bot-chat");
        void deleteLocal(key);
        return;
      }
      if (bot === "main") rememberProjection("bot-chat", key);
      const from = Date.parse(kept[0]!.at);
      void writeLocal<BotConversation>(key, {
        messages: kept,
        activity: kept.length < messages.length ? activity.filter((item) => !(Date.parse(item.at) < from)) : activity,
      });
    },
  };
}

/** The copy with the service's recent messages over it: the copy supplies only what came before them. */
export function withRecent(copy: BotConversation, recent: BotConversation): BotConversation {
  const ids = new Set(recent.messages.map((message) => message.id));
  const from = Math.min(...recent.messages.map((message) => Date.parse(message.at)).filter(Number.isFinite));
  const before = (message: BotMessage) => !ids.has(message.id) && !message.id.startsWith(TURN_PREFIX) && Date.parse(message.at) < from;
  const known = new Set(recent.activity.map((item) => item.id));
  return {
    messages: [...copy.messages.filter(before), ...recent.messages],
    activity: [...copy.activity.filter((item) => !known.has(item.id)), ...recent.activity],
  };
}
