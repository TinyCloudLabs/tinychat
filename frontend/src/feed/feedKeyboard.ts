// Keyboard triage helpers for the feed stream and open decision cards.

const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
const INTERACTIVE_SELECTOR = "button, a[href], summary, [role='button'], [role='link'], [role='menuitem'], [role='option'], [role='switch'], [role='checkbox'], [role='radio']";
const SHIFTED_DIGITS = ["!", "@", "#", "$"] as const;

/** True when keyboard focus is inside a text input, select, or contentEditable region. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as Partial<HTMLElement>;
  if (element.isContentEditable) return true;
  if (typeof element.closest === "function" && element.closest(EDITABLE_SELECTOR)) return true;
  return false;
}

/** True when Ctrl, Meta, or Alt is held so browser and OS shortcuts are never intercepted. */
export function hasDisallowedModifier(event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey">): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}

/** True when the event target is a native or ARIA interactive control whose Enter behavior should be preserved. */
export function isInteractiveControl(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as Partial<HTMLElement>;
  return typeof element.closest === "function" && !!element.closest(INTERACTIVE_SELECTOR);
}

/**
 * Parses 1-4 and Shift+1..4 option shortcuts across keyboard layouts.
 * Uses `event.code` (`Digit1`..`Digit4`) first so shifted digits work reliably regardless of layout.
 */
export function digitShortcut(event: Pick<KeyboardEvent, "key" | "code" | "shiftKey">): { index: number; immediate: boolean } | null {
  const codeMatch = /^Digit([1-4])$/.exec(event.code ?? "");
  if (codeMatch) {
    return { index: Number(codeMatch[1]) - 1, immediate: event.shiftKey };
  }
  if (!event.shiftKey && /^[1-4]$/.test(event.key)) {
    return { index: Number(event.key) - 1, immediate: false };
  }
  if (event.shiftKey) {
    const shifted = SHIFTED_DIGITS.indexOf(event.key as (typeof SHIFTED_DIGITS)[number]);
    if (shifted >= 0) return { index: shifted, immediate: true };
  }
  return null;
}
