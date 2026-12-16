// Saving each bot's history into the owner's space, for the Bots view (TC-3325). Main keeps exactly what its chat over
// Home does: the same approval, the same grant for its own directory and the same reader, and a failure there fails
// the history as it does over Home. Every other bot saves no history: the backend has no route that takes a grant or
// serves a notice for it (TC-3813), so its chat works from the service's copy alone and nothing is requested for it.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import type { BotHistoryAccess } from "./BotsChat";
import { BOT_HISTORY_KEY_MAX_MS, isCurrentHistorySession, readBackendSession } from "./botHistoryKey";
import { authorizeBotHistory } from "./historyAuthorization";
import { botHistoryEnabled, ensureBotHistoryGrant, ensureSiblingHistoryGrant } from "./historyGrant";
import { readBotHistory, readHistoryForBot } from "./historyRead";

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
    saves: (key) => key === "main",
    requestEarlierHistory: async () => (await import("./earlierHistoryRequest")).requestEarlierHistoryAccess(tcw),
    async grant(key) {
      if (key === "main") return ensureBotHistoryGrant(tcw);
      await ensureSiblingHistoryGrant(tcw, key).catch(() => {});
    },
    async read(key, signal, onListed) {
      if (key === "main") return readBotHistory(tcw, signal, { reseal: true, onListed });
      return readHistoryForBot(tcw, key, signal, { reseal: true, onListed }).catch(() => []);
    },
  };
}
