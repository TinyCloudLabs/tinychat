// Whether an app update or install prompt (components/pwa-prompts.tsx) is on screen, for page pills that share its spot.
// null: no <PwaPrompts /> is mounted, so nobody knows.
let visibility: boolean | null = null;
const listeners = new Set<() => void>();

export function getPwaPromptVisibility(): boolean | null {
  return visibility;
}

export function subscribePwaPromptVisibility(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setPwaPromptVisibility(visible: boolean | null): void {
  if (visibility === visible) return;
  visibility = visible;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      console.error("[pwaPromptVisibility] A listener failed", error);
    }
  }
}

/** Tests only: forgets the last prompt state and every subscriber. */
export function __resetPwaPromptVisibilityForTests(): void {
  visibility = null;
  listeners.clear();
}
