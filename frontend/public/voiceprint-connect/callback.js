// Only the initiating tab has the PKCE verifier. No opener or third-party cookies required.
const query = new globalThis.URLSearchParams(globalThis.location.search);
globalThis.history.replaceState(null, "", globalThis.location.pathname);
const state = query.get("state");
if (state && /^[A-Za-z0-9_-]{43}$/.test(state)) {
  const channel = new globalThis.BroadcastChannel(`voiceprint:${state}`);
  channel.postMessage({ state, code: query.has("error") ? null : query.get("code") });
  channel.close();
}
