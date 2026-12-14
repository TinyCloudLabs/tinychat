// Gateway-derived permission offers attached to a turn's SSE `done` event.
// Every offer is minted by the gateway from a real tool refusal (never from sandbox stdout or RPC frames),
// strictly validated with canonical host rules, deduplicated, and capped at MAX_ACCESS_OFFERS per turn.

import { isRecord } from "./guards";
import { listedHost } from "./web-policy";

export const MAX_ACCESS_OFFERS = 4;

export type PrimaryReadArea = "meetings" | "feed_chats" | "files";

export type AccessOffer =
  | { kind: "read_area"; area: PrimaryReadArea; reason: "off" | "ended"; outside?: boolean }
  | { kind: "web_off"; host?: string; outside?: boolean }
  | { kind: "web_site"; host: string; outside?: boolean };

export function accessOfferKey(offer: AccessOffer): string {
  switch (offer.kind) {
    case "read_area": return `read_area:${offer.area}`;
    case "web_off": return `web_off:${offer.host ?? ""}`;
    case "web_site": return `web_site:${offer.host}`;
  }
}

export function parseAccessOffer(input: unknown): AccessOffer | undefined {
  if (!isRecord(input) || typeof input.kind !== "string") return undefined;
  const outside = input.outside === undefined ? undefined : typeof input.outside === "boolean" ? input.outside : null;
  if (outside === null) return undefined;
  if (input.kind === "read_area") {
    if ((input.area !== "meetings" && input.area !== "feed_chats" && input.area !== "files") || (input.reason !== "off" && input.reason !== "ended")) return undefined;
    return { kind: "read_area", area: input.area, reason: input.reason, ...(outside !== undefined ? { outside } : {}) };
  }
  if (input.kind === "web_off") {
    if (input.host === undefined) return { kind: "web_off", ...(outside !== undefined ? { outside } : {}) };
    const canonical = listedHost(input.host);
    if (!canonical || canonical !== input.host) return undefined;
    return { kind: "web_off", host: canonical, ...(outside !== undefined ? { outside } : {}) };
  }
  if (input.kind === "web_site") {
    const canonical = listedHost(input.host);
    if (!canonical || canonical !== input.host) return undefined;
    return { kind: "web_site", host: canonical, ...(outside !== undefined ? { outside } : {}) };
  }
  return undefined;
}

export function parseAccessOffers(input: unknown): AccessOffer[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const offers: AccessOffer[] = [];
  for (const item of input) {
    const offer = parseAccessOffer(item);
    if (!offer) continue;
    const key = accessOfferKey(offer);
    if (seen.has(key)) continue;
    seen.add(key);
    offers.push(offer);
    if (offers.length >= MAX_ACCESS_OFFERS) break;
  }
  return offers;
}
