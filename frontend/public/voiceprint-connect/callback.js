// Only the initiating tab has the PKCE verifier. No opener or third-party cookies required.
const query = new globalThis.URLSearchParams(globalThis.location.search);
globalThis.history.replaceState(null, "", globalThis.location.pathname);
const state = query.get("state");
if (state && /^[A-Za-z0-9_-]{43}$/.test(state)) {
  const channel = new globalThis.BroadcastChannel(`voiceprint:${state}`);
  const issuers = query.getAll("iss");
  const valid = !query.has("error") && query.getAll("state").length === 1 && query.getAll("code").length === 1 &&
    (!issuers.length || (issuers.length === 1 && issuers[0] === "https://api.openkey.so/api/auth"));
  channel.postMessage({ state, code: valid ? query.get("code") : null });
  channel.close();
}
