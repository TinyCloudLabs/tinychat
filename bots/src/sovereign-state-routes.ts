// Signed `/v1/bots/:key/state*` routes (plugged into AppOptions.stateHandler) and cold-start
// `428 { error: "state_hydration_required" }` pre-turn gate for both Phala (`bots/`) and GKE (`bots-regular/`).

import { isRecord } from "./guards";
import { type BotLayout, botLayout, type LayoutRoots } from "./layout";
import type { BotState } from "./manifest";
import { botIdFor, isBotKey, MAIN_KEY, ownerAllowed } from "./owner";
import type { StateHandler } from "./server";
import { type Environment, NonceGuard, SIGNED_SCHEME, verifyCall } from "./signed-call";
import { isSha256Hex, type TcapStateManifestV1 } from "./tcap/index";
import {
  isSovereignContentFile,
  type SovereignAckItem,
  type SovereignContentFile,
  SovereignStateError,
  type SovereignStateStore,
} from "./sovereign-state";

const MAX_STATE_BODY_BYTES = 512 * 1024;
const MESSAGE_POST_PATH = /^\/v1\/bots\/([^/]+)\/messages(?:\/with-history)?$/;

function layoutFor(owner: string, key: string, roots: LayoutRoots): BotLayout {
  if (key === MAIN_KEY) return botLayout(botIdFor(owner), roots);
  return botLayout(botIdFor(owner, key), roots, { botKey: key, ownerId: botIdFor(owner) });
}

function noStoreJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function errorStatus(reason: SovereignStateError["reason"]): number {
  switch (reason) {
    case "too_large": return 413;
    case "io": return 503;
    default: return 400;
  }
}

async function readJsonBody(req: Request, maxBytes = MAX_STATE_BODY_BYTES): Promise<{ ok: true; value: unknown } | { ok: false; status: number }> {
  const bytes = new Uint8Array(await req.arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    return { ok: false, status: bytes.byteLength > maxBytes ? 413 : 400 };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, status: 400 };
  }
}

export interface SovereignStateHandlerOptions {
  readonly store: SovereignStateStore;
  readonly roots: LayoutRoots;
}

/**
 * Signed state route handler mounted on `AppOptions.stateHandler`:
 * - `GET  /v1/bots/:key/state`         — current authoritative state view
 * - `PUT  /v1/bots/:key/state`         — cold-start hydration from owner's TinyCloud space
 * - `PUT  /v1/bots/:key/state/laws`    — owner-only `laws.md` update
 * - `GET  /v1/bots/:key/state/pending` — dirty documents awaiting CAS persistence
 * - `POST /v1/bots/:key/state/ack`     — acknowledge persisted documents by `(file, contentSha256, revision)`
 */
export function createSovereignStateHandler(options: SovereignStateHandlerOptions): StateHandler {
  const { store, roots } = options;

  return async ({ req, owner, key, subpath }) => {
    const layout = layoutFor(owner, key, roots);
    try {
      if (subpath === "" && req.method === "GET") {
        return noStoreJson(store.snapshotView(layout));
      }

      if (subpath === "" && req.method === "PUT") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) return noStoreJson({ error: "invalid" }, parsed.status);
        const body = parsed.value;
        if (!isRecord(body) || !isRecord(body.files)) {
          return noStoreJson({ error: "invalid" }, 400);
        }
        const files: Partial<Record<SovereignContentFile, string | null>> = {};
        for (const [name, value] of Object.entries(body.files)) {
          if (!isSovereignContentFile(name)) return noStoreJson({ error: "invalid" }, 400);
          if (value !== null && typeof value !== "string") return noStoreJson({ error: "invalid" }, 400);
          files[name] = value;
        }
        const manifest = isRecord(body.manifest) ? (body.manifest as Partial<TcapStateManifestV1>) : undefined;
        const view = store.applyHydration(layout, { owner, manifest, files });
        return noStoreJson({ hydrated: view.hydrated, manifest: view.manifest });
      }

      if (subpath === "/laws" && req.method === "PUT") {
        const parsed = await readJsonBody(req, 32 * 1024);
        if (!parsed.ok) return noStoreJson({ error: "invalid" }, parsed.status);
        const body = parsed.value;
        if (!isRecord(body) || typeof body.content !== "string") {
          return noStoreJson({ error: "invalid" }, 400);
        }
        let synced: { sha256: string; revision: number; updatedAt?: string } | undefined;
        if (body.syncedSha256 !== undefined || body.revision !== undefined) {
          if (
            !isSha256Hex(body.syncedSha256)
            || typeof body.revision !== "number"
            || !Number.isSafeInteger(body.revision)
            || body.revision < 1
          ) {
            return noStoreJson({ error: "invalid" }, 400);
          }
          synced = {
            sha256: body.syncedSha256,
            revision: body.revision,
            ...(typeof body.updatedAt === "string" ? { updatedAt: body.updatedAt } : {}),
          };
        }
        const updated = store.updateLawsOwnerOnly(layout, owner, body.content, synced);
        return noStoreJson(updated);
      }

      if (subpath === "/pending" && req.method === "GET") {
        return noStoreJson(store.listPending(layout));
      }

      if (subpath === "/ack" && req.method === "POST") {
        const parsed = await readJsonBody(req, 32 * 1024);
        if (!parsed.ok) return noStoreJson({ error: "invalid" }, parsed.status);
        const body = parsed.value;
        if (!isRecord(body) || !Array.isArray(body.acked)) {
          return noStoreJson({ error: "invalid" }, 400);
        }
        const acked: SovereignAckItem[] = [];
        for (const entry of body.acked) {
          if (
            !isRecord(entry)
            || !isSovereignContentFile(entry.file)
            || !isSha256Hex(entry.contentSha256)
            || typeof entry.revision !== "number"
            || !Number.isSafeInteger(entry.revision)
            || entry.revision < 1
          ) {
            return noStoreJson({ error: "invalid" }, 400);
          }
          acked.push({ file: entry.file, contentSha256: entry.contentSha256, revision: entry.revision });
        }
        return noStoreJson(store.ackPending(layout, acked));
      }

      return new Response(null, { status: 404 });
    } catch (error) {
      if (error instanceof SovereignStateError) {
        return noStoreJson({ error: error.reason }, errorStatus(error.reason));
      }
      return noStoreJson({ error: "state_unavailable" }, 503);
    }
  };
}

export interface StateHydrationGateOptions {
  readonly secret: string;
  readonly accounts: Set<string> | "*";
  readonly environment: Environment;
  readonly roots: LayoutRoots;
  readonly store: SovereignStateStore;
  readonly hasLocalState: (layout: BotLayout) => boolean;
  readonly manifest?: { stateOf(ownerDid: string, key: string): BotState | undefined };
}

/**
 * Cold-start hydration gate wrapping `createApp` / `regularApp` without editing `server.ts`.
 * When a signed turn arrives (`POST /v1/bots/:key/messages*`) for an active bot on an empty host disk
 * (`!store.isHydrated(layout) && !hasLocalState(layout)`), answers strictly pre-dispatch with
 * `428 { error: "state_hydration_required" }` so the backend runs `hydrateState` and retries once.
 */
export function wrapWithStateHydrationGate(
  app: (req: Request) => Promise<Response>,
  options: StateHydrationGateOptions,
): (req: Request) => Promise<Response> {
  const gateNonces = new NonceGuard();
  return async incoming => {
    if (incoming.method !== "POST") return app(incoming);
    const url = new URL(incoming.url);
    const match = MESSAGE_POST_PATH.exec(url.pathname);
    if (!match) return app(incoming);
    const key = match[1]!;
    if (!isBotKey(key)) return app(incoming);
    const authorization = incoming.headers.get("authorization");
    if (!authorization?.startsWith(SIGNED_SCHEME)) return app(incoming);

    const body = new Uint8Array(await incoming.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const claims = verifyCall(
      authorization,
      { method: "POST", path: url.pathname + url.search, body },
      { secret: options.secret, direction: "to-service", environment: options.environment, nonces: gateNonces },
    );
    // Reject invalid/replayed signed requests immediately so a 428-returning request can never be replayed.
    if (!claims || claims.bot !== key || !ownerAllowed(claims.owner, options.accounts)) {
      return new Response(null, { status: 401 });
    }
    const forward = new Request(incoming.url, {
      method: incoming.method,
      headers: incoming.headers,
      body: body.byteLength > 0 ? body : undefined,
    });
    let state: BotState | undefined;
    try {
      state = options.manifest ? options.manifest.stateOf(claims.owner, key) : key === MAIN_KEY ? "active" : undefined;
    } catch {
      return new Response(null, { status: 503 });
    }
    if (state !== "active") return app(forward);

    const layout = layoutFor(claims.owner, key, options.roots);
    try {
      if (options.store.needsHydration(layout, options.hasLocalState(layout))) {
        return noStoreJson({ error: "state_hydration_required" }, 428);
      }
    } catch {
      return new Response(null, { status: 503 });
    }
    return app(forward);
  };
}
