// Local-weights providers may only reach this machine. A base URL is accepted when it is plain http(s) to
// 127.0.0.0/8 or [::1]: no name (not even `localhost`, which a hosts file can point anywhere), no credentials, no
// query or fragment. The gateway also refuses redirects, so a loopback server cannot send a call elsewhere.

const IPV4_LOOPBACK = /^127\.(25[0-5]|2[0-4]\d|1?\d?\d)\.(25[0-5]|2[0-4]\d|1?\d?\d)\.(25[0-5]|2[0-4]\d|1?\d?\d)$/;

export function isLoopbackHost(hostname: string): boolean {
  return IPV4_LOOPBACK.test(hostname) || hostname === "[::1]";
}

/** The normalised base URL (no trailing slash), or an Error saying why it was refused. */
export function loopbackBaseUrl(raw: string): string | Error {
  const url = URL.parse(raw.trim());
  if (!url) return new Error("Local model address is not a URL");
  if (url.protocol !== "http:" && url.protocol !== "https:") return new Error("Local model address must use http or https");
  if (!isLoopbackHost(url.hostname)) return new Error("Local model address must be 127.0.0.1 or [::1]");
  if (url.username || url.password) return new Error("Local model address must not carry credentials");
  if (url.search || url.hash) return new Error("Local model address must not carry a query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
