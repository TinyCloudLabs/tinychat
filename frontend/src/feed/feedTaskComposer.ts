import { createContext } from "react";

// The Feed can copy a draft for the private agent into a schedule for review. No task is created by sending a message.
export const FeedTaskComposer = createContext<((draft: string) => void) | null>(null);
