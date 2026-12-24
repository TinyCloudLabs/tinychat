import type { ReactNode } from "react";

import { FloatingPill, FloatingPillHost } from "./FloatingPill";

/**
 * A short message about the account or the chat model that App shows for a few seconds, above any open prompt and
 * with the keyboard up too. It says that something needs attention, so its dot is neutral.
 */
export function AppNotice({ children }: { children: ReactNode }) {
  return (
    <FloatingPillHost centered zIndex={60} clearsContent showsOverKeyboard role="status" aria-live="polite" aria-atomic="true">
      <FloatingPill className="px-3.5 py-2">
        <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />
        {children}
      </FloatingPill>
    </FloatingPillHost>
  );
}
