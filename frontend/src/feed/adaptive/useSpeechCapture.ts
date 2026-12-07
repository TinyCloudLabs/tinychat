import { useCallback, useEffect, useRef, useState } from "react";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike | undefined;
  };
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionInstanceLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface UseSpeechCaptureOptions {
  onFinalTranscript: (chunk: string) => void;
  lang?: string;
}

export interface UseSpeechCaptureResult {
  supported: boolean;
  listening: boolean;
  interimTranscript: string;
  elapsedSec: number;
  error: string | null;
  start: () => void;
  stop: () => void;
  toggle: () => void;
}

/**
 * Lightweight browser speech-to-text dictation hook for describing an ideal feed by voice.
 * Uses the standard Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) and degrades
 * cleanly when unavailable or microphone permission is denied.
 */
export function useSpeechCapture({
  onFinalTranscript,
  lang = "en-US",
}: UseSpeechCaptureOptions): UseSpeechCaptureResult {
  const supported = getSpeechRecognitionCtor() !== null;
  const [listening, setListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const onFinalRef = useRef(onFinalTranscript);
  onFinalRef.current = onFinalTranscript;

  useEffect(() => {
    if (!listening) {
      setElapsedSec(0);
      return;
    }
    const id = window.setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [listening]);

  const stop = useCallback(() => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        rec.stop();
      } catch {
        /* ignore stop race */
      }
    }
    setListening(false);
    setInterimTranscript("");
  }, []);

  const start = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setError("Voice dictation isn't supported in this browser—type your ideal feed instead.");
      return;
    }
    if (recognitionRef.current) return;
    setError(null);
    setInterimTranscript("");
    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = lang;
      rec.onresult = (event) => {
        let interim = "";
        let finalChunk = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result?.[0]?.transcript ?? "";
          if (!text) continue;
          if (result?.isFinal) finalChunk += `${text.trim()} `;
          else interim += text;
        }
        setInterimTranscript(interim.trim());
        const cleanedFinal = finalChunk.trim();
        if (cleanedFinal) {
          onFinalRef.current(cleanedFinal);
        }
      };
      rec.onerror = (event) => {
        const code = event.error;
        if (code === "not-allowed" || code === "service-not-allowed") {
          setError("Microphone access was blocked. Allow microphone permission or type below.");
        } else if (code === "no-speech") {
          setError("Didn't hear anything—tap Speak again when you're ready.");
        } else if (code !== "aborted") {
          setError("Voice capture stopped unexpectedly. You can keep typing or try again.");
        }
        recognitionRef.current = null;
        setListening(false);
        setInterimTranscript("");
      };
      rec.onend = () => {
        recognitionRef.current = null;
        setListening(false);
        setInterimTranscript("");
      };
      recognitionRef.current = rec;
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setListening(false);
      setError("Could not start microphone capture. You can type your ideal feed below.");
    }
  }, [lang]);

  useEffect(() => {
    return () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        try {
          rec.abort();
        } catch {
          /* ignore */
        }
      }
    };
  }, []);

  const toggle = useCallback(() => {
    if (listening) stop();
    else start();
  }, [listening, start, stop]);

  return { supported, listening, interimTranscript, elapsedSec, error, start, stop, toggle };
}
