import { createContext, useContext, useMemo, type ReactNode, type SetStateAction } from "react";
import type { HomeFeedEntry } from "./feedStoreTypes";

export function commentDraftKey(entry: HomeFeedEntry, question: string) {
  return JSON.stringify([entry.source.agentDid, question]);
}

type DraftSnapshot = { readonly text: string };

class CommentDrafts {
  private readonly drafts = new Map<string, DraftSnapshot>();
  private readonly listeners = new Map<string, Set<() => void>>();

  get size() { return this.drafts.size; }
  take(key: string) {
    const draft = this.drafts.get(key);
    if (this.drafts.delete(key)) this.listeners.get(key)?.forEach((listener) => listener());
    return draft?.text ?? "";
  }

  bind(key: string) {
    const read = () => this.drafts.get(key);
    const write = (value: SetStateAction<string>) => {
      const previous = read()?.text ?? "";
      const text = typeof value === "function" ? value(previous) : value;
      if (text === previous) return;
      if (!text) { this.take(key); return; }
      this.drafts.set(key, { text });
      this.listeners.get(key)?.forEach((listener) => listener());
    };
    return {
      read,
      write,
      // Queueing a comment clears only the draft this editor actually sent.
      consume: (snapshot: DraftSnapshot | undefined) => {
        if (snapshot && read() === snapshot) write("");
      },
      subscribe: (listener: () => void) => {
        let subscribers = this.listeners.get(key);
        if (!subscribers) this.listeners.set(key, subscribers = new Set());
        subscribers.add(listener);
        return () => {
          subscribers.delete(listener);
          if (!subscribers.size) this.listeners.delete(key);
        };
      },
    };
  }
}

const Drafts = createContext<CommentDrafts | null>(null);

export function FeedCommentDraftScope({ account, children }: { account: string | null; children: ReactNode }) {
  const drafts = useMemo(() => account === null ? null : new CommentDrafts(), [account]);
  return <Drafts.Provider value={drafts}>{children}</Drafts.Provider>;
}

export function useCommentDrafts() { return useContext(Drafts); }

export function useCommentDraft(key?: string) {
  const drafts = useCommentDrafts();
  return useMemo(() => key === undefined ? undefined : drafts?.bind(key), [drafts, key]);
}
