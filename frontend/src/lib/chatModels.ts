import { OFFERED_CHAT_MODELS } from "@tinyboilerplate/core";
import type { ModelOption } from "../chat/ModelPicker";
import { dedupedRequest } from "./dedupedFetch";
import { afterFeedFirst } from "./localFirst/requestLanes";

export const CHAT_MODELS_TTL_MS = 60_000;

export interface ChatModelsReader {
  get: <T>(path: string) => Promise<T>;
}

export interface FetchChatModelsOptions {
  backendUrl: string;
  token: string | null | undefined;
  api: ChatModelsReader;
  isCancelled?: () => boolean;
}

/**
 * Fetch `/api/chat/models` after Feed's first load settles (immediate when
 * landing off-Feed or leaving Feed), deduplicated per backend + token for 60s.
 */
export async function fetchEnrichedChatModels({
  backendUrl,
  token,
  api,
  isCancelled,
}: FetchChatModelsOptions): Promise<ModelOption[] | null> {
  return afterFeedFirst(async () => {
    if (isCancelled?.()) return null;
    const load = () => api.get<{ models: ModelOption[] }>("/api/chat/models");
    const result = token
      ? await dedupedRequest(`chat-models\u0000${backendUrl}\u0000${token}`, load, {
          ttlMs: CHAT_MODELS_TTL_MS,
        })
      : await load();
    if (isCancelled?.()) return null;
    const enrichment = new Map((result.models ?? []).map((entry) => [entry.id, entry]));
    return OFFERED_CHAT_MODELS.map(({ id, contextTokens }) => ({
      id,
      contextLength: contextTokens,
      ...enrichment.get(id),
    }));
  });
}
