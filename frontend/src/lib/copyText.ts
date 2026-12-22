import { DeadlineExceededError, withDeadline } from "./abortTimeout";

/**
 * Copy `text` to the clipboard, returning whether it landed.
 *
 * The textarea + execCommand path is not legacy-browser padding: browser
 * clipboard writes reject when the document is not focused, which happens
 * routinely right after a dialog closes or the window loses focus, so the
 * async API alone silently loses copies.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      const request = navigator.clipboard.writeText(text);
      await withDeadline(15000, () => request);
      return true;
    }
  } catch (cause) {
    if (cause instanceof DeadlineExceededError) return false;
    // Fall back to the textarea path below. Browser clipboard writes can fail
    // when the document is not focused.
  }

  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const previous = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.setAttribute("readonly", "");
  try {
    // Stay inside the current focus trap. Never leave a secret behind if copy throws.
    (previous?.closest('[role="dialog"]') ?? document.body).appendChild(textarea);
    textarea.value = text;
    textarea.focus({ preventScroll: true });
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  }
}
