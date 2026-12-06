// Domains (and their subdomains) known to refuse iframe embedding (X-Frame-Options or CSP frame-ancestors).
// Kept in a lazy-only module alongside LinkSheet.tsx so the boot entry chunk does not carry it.
const REFUSES_FRAMING_DOMAINS: readonly string[] = [
  "github.com",
  "linear.app",
  "google.com",
  "youtube.com",
  "youtu.be",
  "x.com",
  "twitter.com",
  "news.ycombinator.com",
  "developer.mozilla.org",
  "cloudflare.com",
  "medium.com",
  "nytimes.com",
  "bbc.com",
  "ts.net",
  "notion.so",
  "notion.site",
  "figma.com",
  "slack.com",
  "atlassian.net",
  "vercel.com",
  "discord.com",
  "linkedin.com",
  "reddit.com",
];

/** True for a site (or subdomain) known to refuse being shown inside another page. */
export function refusesFraming(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return false;
  }
  return REFUSES_FRAMING_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}
