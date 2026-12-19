const WELCOME_SEEN_KEY = "tinychat:feed-welcome-story-seen:v1";

export function readWelcomeStorySeen(accountKey?: string | null): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    const raw = window.localStorage.getItem(WELCOME_SEEN_KEY);
    if (!raw) return false;
    if (!accountKey) return raw === "1";
    const parsed = JSON.parse(raw) as unknown;
    return Boolean(
      parsed &&
        typeof parsed === "object" &&
        (parsed as Record<string, unknown>)[accountKey] === true,
    );
  } catch {
    return false;
  }
}

export function saveWelcomeStorySeen(seen: boolean, accountKey?: string | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (!accountKey) {
      if (seen) window.localStorage.setItem(WELCOME_SEEN_KEY, "1");
      else window.localStorage.removeItem(WELCOME_SEEN_KEY);
      return;
    }
    let map: Record<string, boolean> = {};
    try {
      const existing = JSON.parse(window.localStorage.getItem(WELCOME_SEEN_KEY) || "{}") as unknown;
      if (existing && typeof existing === "object" && !Array.isArray(existing)) {
        map = existing as Record<string, boolean>;
      }
    } catch {
      map = {};
    }
    if (seen) map[accountKey] = true;
    else delete map[accountKey];
    window.localStorage.setItem(WELCOME_SEEN_KEY, JSON.stringify(map));
  } catch {
    /* localStorage unavailable */
  }
}
