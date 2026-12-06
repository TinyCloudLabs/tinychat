import {
  DEFAULT_REQUEST_HEADER_NAME,
  DEFAULT_REQUEST_HEADER_VALUE,
  type SessionStore,
} from "@tinyboilerplate/client";

export interface LinkPreviewResult {
  url: string;
  title: string;
  description?: string;
  html: string;
  partial: boolean;
  contentType: string;
}

/**
 * Request an SSRF-safe, sanitized readable HTML preview of an external HTTPS link
 * from the TinyChat backend (`POST /api/link-preview`).
 */
export async function fetchLinkPreview({
  backendUrl,
  sessionStore,
  url,
  signal,
}: {
  backendUrl: string;
  sessionStore: SessionStore;
  url: string;
  signal?: AbortSignal;
}): Promise<LinkPreviewResult> {
  const token = sessionStore.getToken();
  if (!token) {
    throw new Error("Sign in to preview links.");
  }
  if (sessionStore.isExpired()) {
    sessionStore.clear();
    throw new Error("Session expired. Please sign in again.");
  }

  const base = backendUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/link-preview`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
    },
    body: JSON.stringify({ url }),
  });

  if (res.status === 401) {
    sessionStore.clear();
    throw new Error("Session expired. Please sign in again.");
  }

  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(err?.message || `Preview unavailable (HTTP ${res.status}).`);
  }

  return (await res.json()) as LinkPreviewResult;
}
