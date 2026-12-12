// Preserves a draft typed in the signed-out TrustBot hero across OpenKey sign-in into the signed-in TrustBot composer.
const SIGNED_OUT_TRUSTBOT_DRAFT_KEY = "tinychat:signed-out-trustbot-draft:v1";

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readSignedOutTrustBotDraft(): string {
  try {
    return storage()?.getItem(SIGNED_OUT_TRUSTBOT_DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveSignedOutTrustBotDraft(text: string): void {
  try {
    const store = storage();
    if (!store) return;
    if (text.trim()) store.setItem(SIGNED_OUT_TRUSTBOT_DRAFT_KEY, text);
    else store.removeItem(SIGNED_OUT_TRUSTBOT_DRAFT_KEY);
  } catch {
    /* ignore storage quota */
  }
}

export function takeSignedOutTrustBotDraft(): string | null {
  try {
    const store = storage();
    if (!store) return null;
    const raw = store.getItem(SIGNED_OUT_TRUSTBOT_DRAFT_KEY);
    if (raw === null) return null;
    store.removeItem(SIGNED_OUT_TRUSTBOT_DRAFT_KEY);
    return raw.trim() ? raw : null;
  } catch {
    return null;
  }
}
