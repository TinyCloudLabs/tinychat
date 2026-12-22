import type { KeyboardEvent } from "react";

const FOCUSABLE =
  'button, a[href], textarea, input, select, [tabindex]';

/** Keeps Tab and Shift+Tab inside `root`. */
export function trapTab(event: KeyboardEvent, root: HTMLElement): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  // WebKit can skip every button on Tab. Advance explicitly, respecting the radiogroup's one tab stop.
  event.preventDefault();
  const focusable = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.tabIndex >= 0 && !element.matches(":disabled, input[type=hidden]") && !element.closest("[hidden], [inert]"),
  );
  if (!focusable.length) return;
  const at = focusable.indexOf(document.activeElement as HTMLElement);
  const step = event.shiftKey ? -1 : 1;
  focusable[
    at < 0
      ? step > 0
        ? 0
        : focusable.length - 1
      : (at + step + focusable.length) % focusable.length
  ]!.focus();
}
