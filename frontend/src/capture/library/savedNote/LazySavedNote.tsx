import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import type { SavedNoteProps } from "./SavedNote";

import { voiceNoteTitle } from "@/lib/voiceNotes/voiceNoteStore";
import { useResolvedTheme } from "@/lib/theme";
import { SavedNoteSheetFrame } from "./SavedNoteSheetFrame";

let chunk: Promise<typeof import("./SavedNote")> | undefined;
function loadSavedNote() {
  return chunk ??= import("./SavedNote").catch((error: unknown) => {
    chunk = undefined;
    throw error;
  });
}

let SavedNote = lazy(loadSavedNote);

export function preloadSavedNote(): void {
  // A speculative load leaves the dialog's error and retry handling to the open.
  void loadSavedNote().catch(() => {});
}

class LoadBoundary extends Component<
  { failure: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("[SavedNote] Could not load the note view", error);
  }

  render() {
    return this.state.failed ? this.props.failure : this.props.children;
  }
}

export function LazySavedNote(props: SavedNoteProps) {
  const [attempt, setAttempt] = useState(0);
  const theme = useResolvedTheme() === "dark" ? "night" : "day";
  const withChrome = (body: ReactNode) => props.layout === "sheet" ? (
    <SavedNoteSheetFrame
      id={props.item.id}
      theme={theme}
      title={props.item.title ?? voiceNoteTitle(Date.parse(props.item.startedAt ?? "") || Date.now())}
      meta=""
      onClose={props.onBack}
    >
      {body}
    </SavedNoteSheetFrame>
  ) : <div className="px-6 pt-6">{body}</div>;
  const retry = () => {
    SavedNote = lazy(loadSavedNote);
    setAttempt((n) => n + 1);
  };
  return (
    <LoadBoundary key={attempt} failure={withChrome(
      <p role="alert" className="text-callout text-destructive">
        Couldn’t open the note.{" "}
        <button type="button" className="underline" onClick={retry}>Try again</button>
      </p>,
    )}>
      <Suspense fallback={withChrome(
        <p role="status" className="text-callout text-muted-foreground">Opening the note…</p>,
      )}>
        <SavedNote {...props} />
      </Suspense>
    </LoadBoundary>
  );
}
