// A stand-in for the signed-in client, for the TC-4549 older-connector-keys tests: three connector keys with a stored
// state each, a whole-network approval that is granted or refused, and a record of every ask.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { StepUpConnect } from "@/apps/stepUp";
import { connectorNamedKeyWritesEnabled } from "@/lib/connectors/namedKeyWrites";

export const OWNER = "0x00000000000000000000000000000000000000a1";
export const FIREFLIES = "secrets/fireflies_api_key";
export const GRANOLA = "secrets/granola_api_key";
export const GMEET = "secrets/scoped/google-meet/refresh_token";
export type KeyState = "legacy" | "current" | "absent" | "boom";

const NAMED_KEY_FLAG = "VITE_CONNECTOR_NAMED_KEY_WRITES";
const env = import.meta.env as Record<string, unknown>;
/** Connectors saves under their own keys, as production does: the probe and the move then look at the headers. */
export function withNamedKeyWrites(): () => void {
  const previous = env[NAMED_KEY_FLAG];
  env[NAMED_KEY_FLAG] = "true";
  if (!connectorNamedKeyWritesEnabled()) throw new Error("flag not read");
  return () => { if (previous === undefined) delete env[NAMED_KEY_FLAG]; else env[NAMED_KEY_FLAG] = previous; };
}

export interface FakeOptions {
  did?: string;
  address?: string;
  states?: Partial<Record<string, KeyState>>;
  /** The session already holds the whole-network grant. */
  holdsGrant?: boolean;
  /** What the owner answers on OpenKey's screen. */
  approve?: boolean;
  /** Key paths whose move fails inside the SDK before it writes. */
  failMove?: string[];
}

export function fakeTcw(options: FakeOptions = {}) {
  const address = options.address ?? OWNER;
  const state: Record<string, KeyState> = { [FIREFLIES]: "legacy", [GRANOLA]: "legacy", [GMEET]: "legacy", ...options.states };
  let grant = options.holdsGrant ?? false;
  const log = { probes: 0, reseals: 0, requests: [] as { permissions: unknown; expiryMs: number }[], connects: 0, puts: [] as string[] };
  const tcw = {
    did: options.did ?? `did:pkh:eip155:1:${address}`,
    session: () => ({ address, chainId: 1, sessionKey: "k", siwe: `Expiration Time: ${new Date(Date.now() + 90 * 86_400_000).toISOString()}` }),
    setRuntimePermissionSigner: () => {},
    hasPermissions: () => grant,
    requestPermissions: async (permissions: unknown, request: { expiryMs: number }) => {
      log.requests.push({ permissions, expiryMs: request.expiryMs });
      if (options.approve) grant = true;
      return { approved: options.approve === true };
    },
    secrets: {
      vault: {
        resealToKey: async (_vault: string, keyPath: string, call?: { dryRun?: boolean }) => {
          const now = state[keyPath];
          if (call?.dryRun) {
            log.probes++;
            if (now === "boom") throw new Error("sdk");
            if (now === "absent") return { status: "skipped", reason: "not_found" };
            return { status: now === "legacy" ? "pending" : "already" };
          }
          log.reseals++;
          if (options.failMove?.includes(keyPath)) return { status: "skipped", reason: "write_failed" };
          state[keyPath] = "current";
          return { status: "moved" };
        },
      },
      get: async () => ({ ok: true, data: "value" }),
    },
    kv: { put: async (key: string) => { log.puts.push(key); return { ok: true }; } },
  };
  const connect: StepUpConnect = async () => { log.connects++; return { address: options.address ?? address, openkey: { signMessage: async () => ({ signature: "0x" }) } } as never; };
  return { tcw: tcw as unknown as TinyCloudWeb, state, log, connect };
}
