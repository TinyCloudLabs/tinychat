// Gateway-owned SEP-3415 MCP Events subscriber runtime for TrustBot (tinycloud.one).
// Connects to SEP-3415 MCP servers (poll, push stream, or signed webhook) strictly inside
// bots-gateway, verifies Standard Webhooks signatures, deduplicates and rate-limits events,
// persists cursors/receipts in TEE-sealed storage, and routes verified events to the owner's
// private Feed / wake handler without exposing credentials or raw network access to the sandbox.

import { randomBytes } from "node:crypto";
import { closeSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { Client, fromJsonSchema, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import {
  EventsClientExtension,
  generateWebhookSecret,
  verifyWebhookRequest,
  type EventOccurrence,
  type EventSubscription,
} from "@modelcontextprotocol/client/ext/events";
import { blockedAddress } from "../fetch-guard";
import { isRecord } from "../guards";
import { BOT_ID, botIdFor, OWNER_DID } from "../owner";
import { lockStateDir } from "../state-lock";
import { readBody } from "../gateway";
import { toolText } from "../web";
import {
  createSealedMcpEventsStore,
  DELIVERY_MODES,
  deriveMcpEventsKey,
  emptyOwnerState,
  EVENT_NAME_RE,
  eventFingerprint,
  HOUR_MS,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_RECENT_EVENTS,
  MAX_WATCHES_PER_OWNER,
  MAX_WEBHOOK_BODY_BYTES,
  mcpEventsDir,
  OWNER_RATE_PER_HOUR,
  RECEIPT_CAP,
  redactWatch,
  RETENTION_MS,
  validateServerUrl,
  WATCH_ID_RE,
  WATCH_RATE_PER_HOUR,
  type McpEventDelivery,
  type McpEventsOwnerState,
  type McpEventsStore,
  type McpEventWatch,
  type McpEventWatchPublic,
  type McpVerifiedEvent,
} from "./store";
import { MCP_EVENTS_TOOLS, type McpEventsToolName } from "./tools";

export interface AddWatchInput {
  readonly serverUrl: string;
  readonly eventName: string;
  readonly arguments?: Record<string, unknown>;
  readonly delivery?: McpEventDelivery;
  readonly label?: string;
  readonly bearerToken?: string;
  readonly webhookUrl?: string;
}

export interface McpEventsRuntimeOptions {
  readonly store: McpEventsStore;
  /** Public base URL where external MCP servers POST signed webhooks (e.g. https://bots.tinycloud.one). */
  readonly webhookBaseUrl?: string;
  /** Optional exact origins exempt from HTTPS/DNS-public checks (hermetic tests only). */
  readonly trustedOrigins?: readonly string[];
  /** Optional custom fetch function for outbound MCP HTTP calls (tests / attested fetch). */
  readonly fetch?: typeof fetch;
  /** Optional DNS lookup override for SSRF verification. */
  readonly lookup?: (hostname: string) => Promise<string[]>;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /** Called once for each newly verified, non-duplicate, within-rate-limit event. */
  readonly onEvent?: (ownerId: string, event: McpVerifiedEvent, watch: McpEventWatchPublic) => void | Promise<void>;
  /** Optional bounded structured diagnostic logger. */
  readonly log?: (entry: Record<string, unknown>) => void;
}

interface ActiveStream {
  readonly watchId: string;
  readonly ownerId: string;
  readonly cancel: () => Promise<void>;
}

const ANY_OBJECT_SCHEMA = fromJsonSchema({ type: "object" }, new AjvJsonSchemaValidator());

async function defaultLookup(hostname: string): Promise<string[]> {
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.map(entry => entry.address);
}

function sanitizeData(raw: unknown): Record<string, unknown> {
  const obj = isRecord(raw) ? raw : { value: raw };
  try {
    const encoded = JSON.stringify(obj);
    if (encoded.length <= MAX_EVENT_PAYLOAD_BYTES) return JSON.parse(encoded) as Record<string, unknown>;
    return {
      truncated: true,
      preview: encoded.slice(0, MAX_EVENT_PAYLOAD_BYTES),
    };
  } catch {
    return { truncated: true };
  }
}

export class McpEventsRuntime {
  readonly #states: Map<string, McpEventsOwnerState>;
  readonly #active = new Map<string, ActiveStream>();
  readonly #pendingWebhookSecrets = new Map<string, string>();
  readonly #now: () => number;
  readonly #lookup: (hostname: string) => Promise<string[]>;
  readonly #log: (entry: Record<string, unknown>) => void;
  #stopped = false;

  constructor(private readonly options: McpEventsRuntimeOptions) {
    this.#now = options.now ?? Date.now;
    this.#lookup = options.lookup ?? defaultLookup;
    this.#log = options.log ?? (entry => console.log(JSON.stringify(entry)));
    this.#states = options.store.load();
    for (const [ownerId, state] of this.#states) {
      this.#prune(state);
      options.store.save(ownerId, state);
    }
  }

  /** Resume active poll and push streams for persisted watches after gateway start. */
  startAll(): void {
    if (this.#stopped) return;
    for (const [ownerId, state] of this.#states) {
      for (const watch of state.watches) {
        if (watch.delivery === "poll" || watch.delivery === "push") {
          void this.#startStreamWatch(ownerId, watch).catch(() => undefined);
        }
      }
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    const cancels = [...this.#active.values()].map(stream => stream.cancel().catch(() => undefined));
    this.#active.clear();
    this.#pendingWebhookSecrets.clear();
    await Promise.allSettled(cancels);
  }

  tools() {
    return MCP_EVENTS_TOOLS;
  }

  #state(ownerId: string): McpEventsOwnerState {
    let state = this.#states.get(ownerId);
    if (!state) {
      state = emptyOwnerState();
      this.#states.set(ownerId, state);
    }
    return state;
  }

  #save(ownerId: string, state: McpEventsOwnerState): void {
    this.options.store.save(ownerId, state);
  }

  #prune(state: McpEventsOwnerState): void {
    const now = this.#now();
    const hourCutoff = now - HOUR_MS;
    const retentionCutoff = now - RETENTION_MS;
    state.rate = state.rate.filter(t => t > hourCutoff).slice(-OWNER_RATE_PER_HOUR);
    for (const [id, times] of Object.entries(state.watchRates)) {
      const kept = times.filter(t => t > hourCutoff).slice(-WATCH_RATE_PER_HOUR);
      if (kept.length === 0) delete state.watchRates[id];
      else state.watchRates[id] = kept;
    }
    const entries = Object.entries(state.receipts).filter(([, at]) => at > retentionCutoff);
    if (entries.length > RECEIPT_CAP) {
      entries.sort((a, b) => a[1] - b[1]);
      entries.splice(0, entries.length - RECEIPT_CAP);
    }
    state.receipts = Object.fromEntries(entries);
    if (state.events.length > MAX_RECENT_EVENTS) {
      state.events = state.events.slice(-MAX_RECENT_EVENTS);
    }
  }

  async #assertSafeDestination(rawUrl: string): Promise<URL> {
    const parsed = validateServerUrl(rawUrl, this.options.trustedOrigins);
    if (!parsed) throw new Error("Server URL must be a valid public HTTPS URL without credentials.");
    if (this.options.trustedOrigins?.includes(parsed.origin)) return parsed;
    const ips = await this.#lookup(parsed.hostname);
    if (ips.length === 0 || ips.some(ip => blockedAddress(ip))) {
      throw new Error("Server URL resolves to a blocked or non-public address.");
    }
    return parsed;
  }

  #webhookCallbackUrl(ownerId: string, watchId: string, override?: string): string {
    if (override) {
      const parsed = validateServerUrl(override, this.options.trustedOrigins);
      if (!parsed) throw new Error("Webhook URL must be a valid HTTPS URL.");
      return parsed.href;
    }
    if (!this.options.webhookBaseUrl) {
      throw new Error("Webhook delivery requires BOTS_MCP_WEBHOOK_BASE_URL to be configured on this gateway.");
    }
    const base = this.options.webhookBaseUrl.replace(/\/+$/, "");
    return `${base}/v1/mcp-events/webhook/${ownerId}/${watchId}`;
  }

  async #connectClient(watch: McpEventWatch): Promise<{ client: Client; events: EventsClientExtension }> {
    const baseFetch = this.options.fetch ?? globalThis.fetch;
    const guardedFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const targetUrl = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      await this.#assertSafeDestination(targetUrl);
      if (input instanceof Request) {
        return baseFetch(new Request(input, { ...init, redirect: "error" }));
      }
      return baseFetch(input, { ...init, redirect: "error" });
    }) as typeof fetch;

    const events = new EventsClientExtension();
    const client = new Client(
      { name: "trustbot-mcp-events", version: "1.0.0" },
      { extensions: [events], versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(watch.serverUrl), {
      ...(watch.bearerToken ? { authProvider: { token: async () => watch.bearerToken! } } : {}),
      fetch: guardedFetch,
    });
    await client.connect(transport);
    return { client, events };
  }

  #recordVerifiedEvent(ownerId: string, watch: McpEventWatch, eventId: string, data: unknown, timestamp?: string): McpVerifiedEvent | null {
    const state = this.#state(ownerId);
    this.#prune(state);
    const fp = eventFingerprint(watch.id, eventId);
    if (Object.hasOwn(state.receipts, fp)) return null;

    const now = this.#now();
    const watchRate = state.watchRates[watch.id] ?? [];
    if (state.rate.length >= OWNER_RATE_PER_HOUR || watchRate.length >= WATCH_RATE_PER_HOUR) {
      this.#log({ gateway: "mcp_events", outcome: "rate_limited", watch: watch.id.slice(0, 12) });
      return null;
    }

    state.receipts[fp] = now;
    state.rate.push(now);
    watchRate.push(now);
    state.watchRates[watch.id] = watchRate;
    watch.lastEventAt = now;
    watch.lastError = null;

    const event: McpVerifiedEvent = {
      id: eventId,
      watchId: watch.id,
      serverUrl: watch.serverUrl,
      eventName: watch.eventName,
      delivery: watch.delivery,
      receivedAt: now,
      ...(typeof timestamp === "string" ? { timestamp } : {}),
      data: sanitizeData(data),
    };
    state.events.push(event);
    this.#prune(state);
    this.#save(ownerId, state);

    const publicWatch = redactWatch(watch);
    if (this.options.onEvent) {
      void Promise.resolve(this.options.onEvent(ownerId, event, publicWatch)).catch(() => undefined);
    }
    return event;
  }

  async #startStreamWatch(ownerId: string, watch: McpEventWatch): Promise<void> {
    const activeKey = `${ownerId}:${watch.id}`;
    await this.#active.get(activeKey)?.cancel().catch(() => undefined);
    this.#active.delete(activeKey);

    let client: Client | undefined;
    let subscription: EventSubscription<Record<string, unknown>> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const cancel = async () => {
      if (cancelled) return;
      cancelled = true;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      this.#active.delete(activeKey);
      await subscription?.cancel().catch(() => undefined);
      await client?.close().catch(() => undefined);
    };

    const connectAndSubscribe = async () => {
      const connected = await this.#connectClient(watch);
      client = connected.client;
      subscription = await connected.events.subscribe<Record<string, unknown>>({
        name: watch.eventName,
        arguments: watch.arguments,
        delivery: watch.delivery === "push" ? "push" : "poll",
        ...(watch.cursor !== null ? { cursor: watch.cursor } : {}),
      });
    };

    try {
      await connectAndSubscribe();
      if (cancelled || this.#stopped) {
        await cancel();
        return;
      }
      this.#active.set(activeKey, { watchId: watch.id, ownerId, cancel });
      void (async () => {
        let backoffMs = 1_000;
        while (!cancelled && !this.#stopped) {
          if (subscription) {
            try {
              for await (const occ of subscription as AsyncIterable<EventOccurrence>) {
                if (cancelled || this.#stopped) break;
                backoffMs = 1_000;
                if (subscription?.cursor) watch.cursor = subscription.cursor;
                const eventId = typeof occ.id === "string" && occ.id.length > 0
                  ? occ.id
                  : `${watch.eventName}:${this.#now()}:${randomBytes(6).toString("hex")}`;
                this.#recordVerifiedEvent(ownerId, watch, eventId, occ.data, occ.timestamp);
              }
            } catch (error) {
              if (!cancelled && !this.#stopped) {
                watch.lastError = error instanceof Error ? error.message.slice(0, 240) : "stream_error";
                const st = this.#states.get(ownerId);
                if (st) this.#save(ownerId, st);
              }
            }
          }
          await subscription?.cancel().catch(() => undefined);
          await client?.close().catch(() => undefined);
          subscription = undefined;
          client = undefined;
          if (cancelled || this.#stopped) break;
          await new Promise<void>(resolve => {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              resolve();
            }, backoffMs);
            retryTimer.unref?.();
          });
          backoffMs = Math.min(backoffMs * 2, 30_000);
          if (cancelled || this.#stopped) break;
          try {
            await connectAndSubscribe();
          } catch (error) {
            if (!cancelled && !this.#stopped) {
              watch.lastError = error instanceof Error ? error.message.slice(0, 240) : "reconnect_error";
              const st = this.#states.get(ownerId);
              if (st) this.#save(ownerId, st);
            }
          }
        }
        await cancel();
      })();
    } catch (error) {
      await cancel();
      throw error;
    }
  }

  async #registerWebhookWatch(ownerId: string, watch: McpEventWatch): Promise<void> {
    const secret = watch.webhookSecret ?? generateWebhookSecret();
    const webhookUrl = this.#webhookCallbackUrl(ownerId, watch.id, watch.webhookUrl);
    watch.webhookSecret = secret;
    watch.webhookUrl = webhookUrl;

    const pendingKey = `${ownerId}:${watch.id}`;
    this.#pendingWebhookSecrets.set(pendingKey, secret);
    const { client } = await this.#connectClient(watch);
    try {
      const result = await client.request({
        method: "events/subscribe" as never,
        params: {
          name: watch.eventName,
          arguments: watch.arguments,
          delivery: { mode: "webhook", url: webhookUrl, secret },
        },
      }, ANY_OBJECT_SCHEMA) as { id?: string; subscriptionId?: string; cursor?: string | null };
      watch.subscriptionId = result.id ?? result.subscriptionId ?? watch.id;
      if (typeof result.cursor === "string") watch.cursor = result.cursor;
    } finally {
      this.#pendingWebhookSecrets.delete(pendingKey);
      await client.close().catch(() => undefined);
    }
  }

  async #unregisterWebhookWatch(watch: McpEventWatch): Promise<void> {
    if (watch.delivery !== "webhook" || !watch.webhookUrl) return;
    try {
      const { client } = await this.#connectClient(watch);
      try {
        await client.request({
          method: "events/unsubscribe" as never,
          params: {
            name: watch.eventName,
            arguments: watch.arguments,
            delivery: { url: watch.webhookUrl },
          },
        }, ANY_OBJECT_SCHEMA);
      } finally {
        await client.close().catch(() => undefined);
      }
    } catch {
      // Best-effort remote unsubscribe; local state and secret are always removed.
    }
  }

  listWatchesByOwnerId(ownerId: string): McpEventWatchPublic[] {
    const state = this.#states.get(ownerId);
    return state ? state.watches.map(redactWatch) : [];
  }

  listEventsByOwnerId(ownerId: string, limit = 25): McpVerifiedEvent[] {
    const state = this.#states.get(ownerId);
    if (!state) return [];
    const cap = Math.max(1, Math.min(MAX_RECENT_EVENTS, limit));
    return state.events.slice(-cap);
  }

  async addWatchByOwnerId(ownerId: string, input: AddWatchInput): Promise<McpEventWatchPublic> {
    const parsedUrl = await this.#assertSafeDestination(input.serverUrl);
    if (typeof input.eventName !== "string" || !EVENT_NAME_RE.test(input.eventName)) {
      throw new Error("Invalid SEP-3415 event name.");
    }
    const delivery: McpEventDelivery = input.delivery ?? "poll";
    if (!DELIVERY_MODES.includes(delivery)) {
      throw new Error("Unsupported delivery mode; expected poll, push, or webhook.");
    }
    const args = input.arguments === undefined ? {} : isRecord(input.arguments) ? input.arguments : null;
    if (args === null) throw new Error("Event arguments must be a JSON object.");
    const label = input.label === undefined ? undefined : input.label.trim().slice(0, 120);

    const state = this.#state(ownerId);
    if (state.watches.length >= MAX_WATCHES_PER_OWNER) {
      throw new Error(`Watch limit reached (${MAX_WATCHES_PER_OWNER} per owner). Remove an unused watch first.`);
    }

    const watch: McpEventWatch = {
      id: randomBytes(16).toString("hex"),
      serverUrl: parsedUrl.href,
      eventName: input.eventName,
      arguments: args,
      delivery,
      ...(label ? { label } : {}),
      createdAt: this.#now(),
      cursor: null,
      subscriptionId: null,
      ...(typeof input.bearerToken === "string" && input.bearerToken.length > 0 ? { bearerToken: input.bearerToken } : {}),
      ...(typeof input.webhookUrl === "string" && input.webhookUrl.length > 0 ? { webhookUrl: input.webhookUrl } : {}),
      lastEventAt: null,
      lastError: null,
    };

    if (delivery === "webhook") {
      await this.#registerWebhookWatch(ownerId, watch);
    } else {
      await this.#startStreamWatch(ownerId, watch);
    }

    state.watches.push(watch);
    this.#save(ownerId, state);
    this.#log({ gateway: "mcp_events", outcome: "watch_added", delivery, watch: watch.id.slice(0, 12) });
    return redactWatch(watch);
  }

  async removeWatchByOwnerId(ownerId: string, watchId: string): Promise<boolean> {
    if (!WATCH_ID_RE.test(watchId)) return false;
    const state = this.#states.get(ownerId);
    if (!state) return false;
    const idx = state.watches.findIndex(w => w.id === watchId);
    if (idx === -1) return false;
    const [removed] = state.watches.splice(idx, 1);
    await this.#active.get(`${ownerId}:${watchId}`)?.cancel().catch(() => undefined);
    if (removed && removed.delivery === "webhook") {
      await this.#unregisterWebhookWatch(removed);
    }
    delete state.watchRates[watchId];
    this.#save(ownerId, state);
    this.#log({ gateway: "mcp_events", outcome: "watch_removed", watch: watchId.slice(0, 12) });
    return true;
  }

  /** Handle TrustBot `/v1/mcp/app` tool calls (`list_mcp_watches`, `watch_mcp_events`, `unwatch_mcp_events`). */
  async handleTool(ownerId: string, name: McpEventsToolName, args: Record<string, unknown>): Promise<ReturnType<typeof toolText>> {
    if (name === "list_mcp_watches") {
      const includeRecentEvents = args.includeRecentEvents !== false;
      return toolText(JSON.stringify({
        watches: this.listWatchesByOwnerId(ownerId),
        ...(includeRecentEvents ? { recentEvents: this.listEventsByOwnerId(ownerId, 20) } : {}),
      }));
    }
    if (name === "watch_mcp_events") {
      if (typeof args.serverUrl !== "string" || typeof args.eventName !== "string") {
        return toolText("watch_mcp_events requires serverUrl and eventName.", true);
      }
      // Sandbox tools never accept raw credentials or webhook URL overrides.
      if ("bearerToken" in args || "webhookUrl" in args || "secret" in args) {
        return toolText("Credentials and callback overrides cannot be supplied from the sandbox.", true);
      }
      try {
        const created = await this.addWatchByOwnerId(ownerId, {
          serverUrl: args.serverUrl,
          eventName: args.eventName,
          ...(isRecord(args.arguments) ? { arguments: args.arguments } : {}),
          ...(typeof args.delivery === "string" ? { delivery: args.delivery as McpEventDelivery } : {}),
          ...(typeof args.label === "string" ? { label: args.label } : {}),
        });
        return toolText(JSON.stringify({ watch: created }));
      } catch (error) {
        return toolText(error instanceof Error ? error.message : "Failed to start MCP event watch.", true);
      }
    }
    if (name === "unwatch_mcp_events") {
      const watchId = typeof args.watchId === "string" ? args.watchId : "";
      if (!WATCH_ID_RE.test(watchId)) return toolText("watchId must be a 32-character hex watch ID.", true);
      const removed = await this.removeWatchByOwnerId(ownerId, watchId);
      if (!removed) return toolText("Watch not found.", true);
      return toolText(JSON.stringify({ removed: true, watchId }));
    }
    return toolText("Unknown MCP events tool.", true);
  }

  /**
   * Cryptographically verify and ingest an inbound SEP-3415 signed webhook POST:
   * `POST /mcp-events-webhook/<ownerId>/<watchId>`.
   * Handles both the SEP-3415 verification handshake (`challenge`) and Standard Webhooks event delivery.
   */
  async handleWebhook(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const match = /^\/mcp-events-webhook\/([0-9a-f]{64})\/([0-9a-f]{32})$/.exec(new URL(req.url).pathname);
    if (!match) return new Response(null, { status: 404 });
    const ownerId = match[1]!;
    const watchId = match[2]!;

    const state = this.#states.get(ownerId);
    const watch = state?.watches.find(w => w.id === watchId && w.delivery === "webhook");
    const pendingSecret = this.#pendingWebhookSecrets.get(`${ownerId}:${watchId}`);
    if (!watch && !pendingSecret) return new Response(null, { status: 404 });

    const raw = await readBody(req, MAX_WEBHOOK_BODY_BYTES, 15_000);
    if (raw === "too_large") return new Response(null, { status: 413 });
    if (raw === "timeout") return new Response(null, { status: 408 });

    const clonedReq = new Request(req.url, {
      method: "POST",
      headers: req.headers,
      body: Buffer.from(raw),
    });

    const verified = await verifyWebhookRequest(clonedReq, {
      forSubscription: (subId) => {
        if (!watch?.webhookSecret) return [];
        if (watch.subscriptionId === subId || watch.id === subId) return [watch.webhookSecret];
        return [];
      },
      pending: () => {
        const list: string[] = [];
        if (pendingSecret) list.push(pendingSecret);
        if (watch?.webhookSecret) list.push(watch.webhookSecret);
        return list;
      },
    });

    if (verified.kind === "verification" || verified.kind === "rejected") {
      return verified.response;
    }

    if (verified.kind === "event" && watch) {
      const eventId = typeof verified.event.id === "string" && verified.event.id.length > 0
        ? verified.event.id
        : (req.headers.get("webhook-id") ?? `${watch.eventName}:${this.#now()}`);
      this.#recordVerifiedEvent(ownerId, watch, eventId, verified.event.data, verified.event.timestamp);
    }
    return new Response(null, { status: 204 });
  }

  /**
   * Authenticated owner control socket handler:
   * - `GET  /mcp-events/<owner>/watches`
   * - `POST /mcp-events/<owner>/watches`
   * - `DELETE /mcp-events/<owner>/watches/<watchId>`
   * - `GET  /mcp-events/<owner>/events`
   */
  async control(req: Request): Promise<Response | undefined> {
    const pathname = new URL(req.url).pathname;
    if (pathname.startsWith("/mcp-events-webhook/")) {
      return this.handleWebhook(req);
    }
    const match = /^\/mcp-events\/([^/]+)(\/.*)$/.exec(pathname);
    if (!match) return undefined;
    let owner: string;
    try { owner = decodeURIComponent(match[1]!); } catch { return new Response(null, { status: 400 }); }
    if (!OWNER_DID.test(owner)) return new Response(null, { status: 400 });
    const ownerId = botIdFor(owner);
    const suffix = match[2]!;

    if (suffix === "/watches") {
      if (req.method === "GET") {
        return Response.json({ watches: this.listWatchesByOwnerId(ownerId) }, { headers: { "cache-control": "no-store" } });
      }
      if (req.method === "POST") {
        const body: unknown = await req.json().catch(() => null);
        if (!isRecord(body) || typeof body.serverUrl !== "string" || typeof body.eventName !== "string") {
          return Response.json({ error: "invalid_watch" }, { status: 400 });
        }
        try {
          const watch = await this.addWatchByOwnerId(ownerId, {
            serverUrl: body.serverUrl,
            eventName: body.eventName,
            ...(isRecord(body.arguments) ? { arguments: body.arguments } : {}),
            ...(typeof body.delivery === "string" ? { delivery: body.delivery as McpEventDelivery } : {}),
            ...(typeof body.label === "string" ? { label: body.label } : {}),
            ...(typeof body.bearerToken === "string" ? { bearerToken: body.bearerToken } : {}),
            ...(typeof body.webhookUrl === "string" ? { webhookUrl: body.webhookUrl } : {}),
          });
          return Response.json({ watch }, { status: 201, headers: { "cache-control": "no-store" } });
        } catch (error) {
          return Response.json(
            { error: "watch_failed", message: error instanceof Error ? error.message : "Failed to register watch." },
            { status: 400 },
          );
        }
      }
      return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    }

    const deleteWatch = /^\/watches\/([0-9a-f]{32})$/.exec(suffix);
    if (deleteWatch) {
      if (req.method !== "DELETE") return new Response(null, { status: 405, headers: { allow: "DELETE" } });
      const removed = await this.removeWatchByOwnerId(ownerId, deleteWatch[1]!);
      return removed ? new Response(null, { status: 204 }) : new Response(null, { status: 404 });
    }

    if (suffix === "/events") {
      if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      return Response.json({ events: this.listEventsByOwnerId(ownerId) }, { headers: { "cache-control": "no-store" } });
    }

    return new Response(null, { status: 404 });
  }

  /** Account erase: stop all active watches for `owner`, clear memory, and remove sealed state. */
  async erase(owner: string): Promise<void> {
    const ownerId = BOT_ID.test(owner) ? owner : botIdFor(owner);
    const cancels: Array<Promise<void>> = [];
    for (const [key, stream] of this.#active) {
      if (stream.ownerId === ownerId) {
        cancels.push(stream.cancel().catch(() => undefined));
        this.#active.delete(key);
      }
    }
    for (const key of [...this.#pendingWebhookSecrets.keys()]) {
      if (key.startsWith(`${ownerId}:`)) this.#pendingWebhookSecrets.delete(key);
    }
    await Promise.allSettled(cancels);
    this.#states.delete(ownerId);
    this.options.store.remove(ownerId);
  }
}

export interface McpEventsGateway {
  readonly runtime: McpEventsRuntime;
  stop(): Promise<void>;
}

/**
 * Start the gateway-owned MCP Events subscriber using the dstack HKDF sealing key and
 * an exclusive state directory lock (matching feed-post-runtime.ts).
 */
export async function startMcpEventsGateway(options: {
  readonly root: string;
  readonly webhookBaseUrl?: string;
  readonly trustedOrigins?: readonly string[];
  readonly sealKey?: () => Promise<Uint8Array>;
  readonly onEvent?: McpEventsRuntimeOptions["onEvent"];
  readonly fetch?: typeof fetch;
  readonly lookup?: McpEventsRuntimeOptions["lookup"];
  readonly now?: () => number;
}): Promise<McpEventsGateway> {
  const dir = mcpEventsDir(options.root);
  const key = await deriveMcpEventsKey(options.sealKey);
  let lock: number | undefined;
  try {
    lock = lockStateDir(dir, "mcp_events_locked");
    const store = createSealedMcpEventsStore(dir, key);
    const runtime = new McpEventsRuntime({
      store,
      webhookBaseUrl: options.webhookBaseUrl,
      trustedOrigins: options.trustedOrigins,
      onEvent: options.onEvent,
      fetch: options.fetch,
      lookup: options.lookup,
      now: options.now,
    });
    runtime.startAll();
    return {
      runtime,
      async stop() {
        await runtime.stop();
        key.fill(0);
        if (lock !== undefined) closeSync(lock);
        lock = undefined;
      },
    };
  } catch (error) {
    key.fill(0);
    if (lock !== undefined) closeSync(lock);
    throw error;
  }
}
