// Hosts on a private network (TC-4663): a tailnet, the local network, this machine. The link sheet shows a short note
// with Open in browser for these instead of framing the page, opening it in the desktop child WebView or asking the
// link-preview backend, which cannot reach them.

const PRIVATE_HOSTNAMES: readonly string[] = ["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"];
const PRIVATE_SUFFIXES: readonly string[] = [".ts.net", ".local", ".localhost", ".internal", ".lan", ".home.arpa", ".localdomain"];

function parseIpv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return undefined;
  const octets = parts.map(Number);
  return octets.every((n) => n <= 255) ? octets : undefined;
}

function isPrivateIpv4([a, b]: number[]): boolean {
  return a === 0 // 0.0.0.0/8
    || a === 10 // 10.0.0.0/8
    || a === 127 // loopback
    || (a === 100 && b >= 64 && b <= 127) // 100.64.0.0/10 (CGNAT, tailnets)
    || (a === 169 && b === 254) // link-local
    || (a === 172 && b >= 16 && b <= 31) // 172.16.0.0/12
    || (a === 192 && b === 168); // 192.168.0.0/16
}

/** The eight 16-bit groups of an IPv6 address as the URL parser writes it (hex, `::` compressed), else undefined. */
function parseIpv6(host: string): number[] | undefined {
  const halves = host.split("::");
  if (halves.length > 2) return undefined;
  const groups = (part: string) => (part ? part.split(":") : []);
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!all.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return all.map((group) => parseInt(group, 16));
}

function isPrivateIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const leadingZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (leadingZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  if (leadingZero && g5 === 0xffff) return isPrivateIpv4([g6 >> 8, g6 & 0xff]); // IPv4-mapped
  return (g0 & 0xfe00) === 0xfc00 // fc00::/7 (unique local)
    || (g0 & 0xffc0) === 0xfe80; // fe80::/10 (link-local)
}

/** True when the URL's host is on a private network: tailnet, `.local`, localhost, RFC 1918, CGNAT, link-local, ULA. */
export function isPrivateHost(url: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (!hostname) return false;
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const groups = parseIpv6(hostname.slice(1, -1));
    return groups ? isPrivateIpv6(groups) : false;
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4) return isPrivateIpv4(ipv4);
  if (!hostname.includes(".")) return true; // single-label names only resolve on a local network
  return PRIVATE_HOSTNAMES.includes(hostname) || PRIVATE_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}
