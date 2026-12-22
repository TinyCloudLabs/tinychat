import { useEffect, useRef, useState } from "react";
import { copyText } from "./copyText";

/** Never include clipboard contents or browser errors in feedback (links and webhook secrets). */
export function useCopyFeedback(scope?: string | null) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const busy = useRef<symbol | null>(null);
  useEffect(() => {
    busy.current = null;
    setState("idle");
  }, [scope]);
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = async (text: string) => {
    if (busy.current) return;
    const attempt = Symbol();
    busy.current = attempt;
    setState("copying");
    const ok = await copyText(text);
    if (busy.current !== attempt) return;
    busy.current = null;
    setState(ok ? "copied" : "failed");
  };
  return { copy, pending: state === "copying", failed: state === "failed", label: state === "copying" ? "Copying…" : state === "copied" ? "Copied" : null };
}
