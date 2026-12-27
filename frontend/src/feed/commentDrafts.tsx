import { createContext, useContext, useMemo, type ReactNode, type SetStateAction } from "react";
import type { HomeFeedEntry } from "./feedStoreTypes";

export function commentDraftKey(entry: HomeFeedEntry, question: string) {
  return JSON.stringify([entry.source.agentDid, question]);
}

type DraftSnapshot = { readonly text: string };

class CommentDrafts {
  private readonly drafts = new Map<string, DraftSnapshot>();
  private readonly listeners = new Map<string, Set<() => void>>();

  bind(key: string) {
    const read = () => this.drafts.get(key);
    const write = (value: SetStateAction<string>) => {
      const previous = read()?.text ?? "";
      const text = typeof value === "function" ? value(previous) : value;
      if (text === previous) return;
      if (text) this.drafts.set(key, { text });
      else this.drafts.delete(key);
      this.listeners.get(key)?.forEach((listener) => listener());
    };
    return {
      read,
      write,
      // A confirmation can outlive the card editor. It owns only the exact draft it took a copy of.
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

export function useCommentDraft(key?: string) {
  const drafts = useContext(Drafts);
  return useMemo(() => key === undefined ? undefined : drafts?.bind(key), [drafts, key]);
}
