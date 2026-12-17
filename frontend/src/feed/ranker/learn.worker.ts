// Learns off the UI thread (see learnRunner.ts): replaying past visits trains one small model per visit.
import type { RankSession } from "@tinyboilerplate/core/feed/ranker";
import { learn, type LearnedState } from "./learn";

export interface LearnRequest { sessions: RankSession[]; nowMs: number }
export type LearnReply = { state: LearnedState } | { error: string };

self.onmessage = (event: MessageEvent<LearnRequest>) => {
  try {
    self.postMessage({ state: learn(event.data.sessions, event.data.nowMs) } satisfies LearnReply);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies LearnReply);
  }
};
