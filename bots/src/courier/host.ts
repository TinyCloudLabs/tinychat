import { DEFAULT_HOST } from "@tinycloud/courier";

/**
 * The TinyCloud node the Courier asks owners to grant on and restores their sessions against: `COURIER_HOST`, the
 * variable the Courier CLI reads, else TinyCloud's node. Each owner's reads and writes still follow that owner's
 * location record; this host is the node for owners without one. Sealed peer records name the host they were made
 * under, so records from an earlier host stay closed after it changes.
 */
export function courierHost(env: Record<string, string | undefined> = process.env): string {
  const configured = env.COURIER_HOST;
  if (configured === undefined || configured === "") return DEFAULT_HOST;
  let url: URL;
  try { url = new URL(configured); } catch { throw new Error("COURIER_HOST must be a node origin"); }
  const loopback = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (!(url.protocol === "https:" || loopback) || url.username || url.password
    || configured.replace(/\/$/, "") !== url.origin) throw new Error("COURIER_HOST must be a node origin");
  return url.origin;
}
