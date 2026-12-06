import { useCallback, useEffect, useState } from "react";
import { SESSION_ENDED_NOTICE } from "./sessionRestore";

/**
 * The signed-out notice for a person whose saved session was refused (TC-4416). It is shown only when the server runs the account
 * erase: with the switch off, or while it is not yet known, nothing is said and the signed-out screen reads as it did.
 * `mark()` is called where the restore ends signed out and a session had existed; the notice waits here until the screen is signed
 * out and the switch is known to be on, and is dropped if the person leaves the signed-out screen first.
 */
export function useSessionEndedNotice(options: { signedOut: boolean; enabled: boolean; show: (notice: string) => void }): () => void {
  const { signedOut, enabled, show } = options;
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!pending) return;
    if (!signedOut) {
      setPending(false);
      return;
    }
    if (!enabled) return;
    setPending(false);
    show(SESSION_ENDED_NOTICE);
  }, [pending, signedOut, enabled, show]);
  return useCallback(() => setPending(true), []);
}
