import { useEffect, type ReactNode } from "react";

import { installCaptureEngine } from "@/lib/voiceNotes/captureEngine";
import { markExo } from "@/lib/perfMarks";

/**
 * Starts the web or Tauri engine install and renders the app at once (Local-First 1.4):
 * the shell, Feed and Library paint from the device while the engine opens and
 * recovers interrupted recordings. Only the recorder controls wait. They read
 * `captureEngineAvailable()` through the capability subscription, which the
 * install notifies after recovery has finished, so no new recording can start
 * before then. A failed install is logged and the app keeps running without a
 * recorder: it never falls back to the native binding.
 */
export function CaptureEngineGate({ children }: { children: ReactNode }) {
  useEffect(() => {
    installCaptureEngine()
      .catch((caught: unknown) => {
        console.error("[VoiceNotes] Could not start the recorder engine", caught);
      })
      .finally(() => {
        markExo("exo:engine-ready");
      });
  }, []);
  return <>{children}</>;
}
