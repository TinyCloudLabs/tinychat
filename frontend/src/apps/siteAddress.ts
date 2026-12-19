// tinycloud.site addresses, and One's own address for opening one. Light on purpose: the Feed's link sheet uses it.
import { PATHS } from "@/shell/routes";

const SITE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.tinycloud\.site$/;

export interface SiteTarget {
  /** `<name>.tinycloud.site`. */
  host: string;
  /** Path and query on the site, starting with "/". */
  path: string;
}

/** The site an address, a bare host or a site's bare name points to, or null when it is not a tinycloud.site site. */
export function siteTargetOf(input: string): SiteTarget | null {
  const text = input.trim();
  if (text === "" || /\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return null;
  const host = text.includes("://") || url.hostname.includes(".") ? url.hostname : `${url.hostname}.tinycloud.site`;
  return SITE_HOST.test(host) ? { host, path: `${url.pathname}${url.search}` } : null;
}

export const siteUrl = (target: SiteTarget): string => `https://${target.host}${target.path}`;

/** One's screen for opening this site, with its address filled in. */
export function openSitePath(target: SiteTarget): string {
  return `${PATHS.openSite}?site=${encodeURIComponent(`${target.host}${target.path === "/" ? "" : target.path}`)}`;
}
