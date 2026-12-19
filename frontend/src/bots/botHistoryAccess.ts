// Main keeps its existing archive. Start additional archives only for bots created with that choice.
// Existing bots may have service-only messages that the first archive grant would otherwise hide.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import type { BotHistoryAccess, ControllerBot } from "./BotsChat";
import { SIBLING_BOT_KEY } from "./botHistoryPath";
import { BOT_HISTORY_KEY_MAX_MS, isCurrentHistorySession, readBackendSession } from "./botHistoryKey";
import { authorizeBotHistory } from "./historyAuthorization";
import { botHistoryEnabled, ensureBotHistoryGrant, ensureSiblingHistoryGrant, hasGrantedHistory } from "./historyGrant";
import { readBotHistory, readHistoryForBot } from "./historyRead";

function saves(key: string, bot?: ControllerBot): boolean {
  return key === "main" || (SIBLING_BOT_KEY.test(key) && bot?.key === key &&
    bot.environment === "private" && bot.state === "active" && bot.archiveHistory === true);
}

export function historyAccessFor(tcw: TinyCloudWeb, authorize = authorizeBotHistory): BotHistoryAccess {
  // Opening the conversation and sending from Feed can overlap. They request
  // exactly the same key and lifetime. Never cache approval after the request.
  let pending: { current: () => boolean; request: Promise<void> } | undefined;
  return {
    enabled: botHistoryEnabled,
    authorize(onApproval) {
      if (pending?.current()) return pending.request;
      const session = tcw.session();
      const token = readBackendSession()?.token;
      const current = () => !!session && isCurrentHistorySession(tcw, session) && token === readBackendSession()?.token;
      const request = authorize(tcw, undefined, undefined, { expiryMs: BOT_HISTORY_KEY_MAX_MS, ...(onApproval ? { onApproval } : {}) })
        .then(() => { if (!current()) throw new Error("history_session_changed"); })
        .finally(() => { if (pending?.request === request) pending = undefined; });
      pending = { current, request };
      return request;
    },
    saves,
    requestEarlierHistory: async () => (await import("./earlierHistoryRequest")).requestEarlierHistoryAccess(tcw),
    async grant(key, bot) {
      if (key === "main") return ensureBotHistoryGrant(tcw);
      if (!saves(key, bot)) throw new Error("history_not_enabled");
      return ensureSiblingHistoryGrant(tcw, key);
    },
    async granted(key, bot) {
      return saves(key, bot) && hasGrantedHistory(key);
    },
    async read(key, signal, onListed, bot) {
      if (key === "main") return readBotHistory(tcw, signal, { reseal: true, onListed });
      if (!saves(key, bot)) throw new Error("history_not_enabled");
      return readHistoryForBot(tcw, key, signal, { reseal: true, onListed });
    },
  };
}
