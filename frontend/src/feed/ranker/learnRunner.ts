import type { RankSession } from "@tinyboilerplate/core/feed/ranker";
import type { LearnedState } from "./learn";
import type { LearnReply, LearnRequest } from "./learn.worker";

export type LearnRunner = (sessions: RankSession[], nowMs: number) => Promise<LearnedState>;

/** Learns in a Worker. Where none can run, it rejects and the rules keep ordering the Feed: learning never blocks the page. */
export const learnInWorker: LearnRunner = (sessions, nowMs) => new Promise((resolve, reject) => {
  if (typeof Worker === "undefined") {
    reject(new Error("No Worker to learn in"));
    return;
  }
  const worker = new Worker(new URL("./learn.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (event: MessageEvent<LearnReply>) => {
    worker.terminate();
    if ("state" in event.data) resolve(event.data.state);
    else reject(new Error(event.data.error));
  };
  worker.onerror = () => {
    worker.terminate();
    reject(new Error("The learning worker did not start"));
  };
  worker.postMessage({ sessions, nowMs } satisfies LearnRequest);
});
