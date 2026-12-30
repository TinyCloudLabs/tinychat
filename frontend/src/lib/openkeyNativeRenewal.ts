import type { NativeSession, OpenKeyNative } from "@openkey/sdk-capacitor";
import type { NativeActivation } from "./openkeyNative";
import { logSession } from "./debugLog";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { SessionStore } from "@tinyboilerplate/client";
import { voiceNoteSaveBusy, whenVoiceNoteSavesIdle } from "./voiceNotes/recorderSaves";
import { schedulePendingVoiceNotesRecovery } from "../chat/pendingVoiceNotesRecovery";

export const NATIVE_SESSION_ENDED_MESSAGE = "Your OpenKey session ended — sign in again.";
export const NATIVE_STORAGE_MESSAGE = "Couldn't access secure storage on this device. Please try again.";
export const NATIVE_RENEWAL_UNAVAILABLE_MESSAGE = "Can't renew your OpenKey session right now. We'll retry automatically.";

type Delegation = NativeSession["delegation"];
type Verified = { token: string; expiresIn: number; address: string };

function expiryMs(value: string | number): number {
  return typeof value === "number" ? value * 1000 : Date.parse(value);
}

export function nativeGrantExpiryMs(session: NativeSession): number {
  return expiryMs(session.delegation.expiresAt);
}

/** TC-4601: a leased grant (Renewal ON) renews through the node under its owner-signed lease, never through OpenKey. */
export function nativeSessionLeased(session: Pick<NativeSession, "renewalMode">): boolean {
  return session.renewalMode === "leased";
}

/** One leased renewal: the backend bearer reissued from the node's renewal, and the end the node now renews to. */
export interface LeasedRenewal {
  verified: Verified;
  /** The node-verified renewed end of the grant, in Unix ms. */
  effectiveEndMs: number;
}

/**
 * Node-confirmed ends of leased grants on this device, by delegation CID: the end, when it was learned, and when the
 * next renewal is due by (the earlier of that end and the reissued bearer's end; a verify-renewal bearer lasts at most
 * a day).
 */
const leasedEnds = new Map<string, { end: number; at: number; refreshBy: number }>();

/** Record the end the node confirmed for a leased grant (boot restore and each leased renewal). */
export function rememberLeasedEnd(delegationCid: string | undefined, endMs: number, now = Date.now(), bearerEndMs = Infinity): void {
  if (delegationCid && Number.isFinite(endMs)) leasedEnds.set(delegationCid, { end: endMs, at: now, refreshBy: Math.min(endMs, bearerEndMs) });
}

function leasedEndOf(session: NativeSession): { end: number; at: number; refreshBy: number } | undefined {
  const cid = session.delegation.delegationCid;
  return cid ? leasedEnds.get(cid) : undefined;
}

/** Tests only. */
export function clearLeasedEndsForTests(): void {
  leasedEnds.clear();
}

/** When the grant stops carrying authority: the node-confirmed renewed end of a leased grant, else its signed end. */
export function nativeEffectiveEndMs(session: NativeSession): number {
  const signed = nativeGrantExpiryMs(session);
  if (!nativeSessionLeased(session)) return signed;
  const leased = leasedEndOf(session)?.end;
  return leased !== undefined && leased > signed ? leased : signed;
}

/**
 * When a leased grant renews next: a quarter of the confirmed window (at most ten minutes) before it is due (the
 * node-confirmed end or the bearer's end, whichever is first), and never sooner than a minute after that was learned,
 * so a node that has not extended yet is asked again on a bounded schedule. Before the first leased renewal the
 * signed window's schedule applies.
 */
function leasedRenewAt(session: NativeSession, jitterMs: number): number {
  const known = leasedEndOf(session);
  if (!known) return nativeRenewAt(session, jitterMs);
  const lead = Math.min(600_000, Math.max(0, known.refreshBy - known.at) / 4);
  return Math.max(known.refreshBy - lead, known.at + 60_000) + Math.max(0, Math.min(10_000, jitterMs));
}

/** Same lifetime-bounded lead used by the approved SDK's delegationNeedsRenewalNow. */
export function renewalLeadMs(delegation: Pick<Delegation, "issuedAt" | "expiresAt">): number {
  const expires = expiryMs(delegation.expiresAt);
  const issued = delegation.issuedAt ? Date.parse(delegation.issuedAt) : NaN;
  return Math.min(600_000, Number.isFinite(issued) && issued < expires ? (expires - issued) / 4 : 600_000);
}

/** OpenKey's minimum renewal interval: the earliest a renewal may run, counted from the delegation's issue time. */
export function nativeMinimumRenewAt(delegation: Pick<Delegation, "issuedAt" | "expiresAt">): number {
  const issued = delegation.issuedAt ? Date.parse(delegation.issuedAt) : NaN;
  return Number.isFinite(issued) ? issued + Math.min(60_000, renewalLeadMs(delegation)) : 0;
}

export function nativeRenewAt(session: NativeSession, jitterMs = 0): number {
  const delegation = session.delegation;
  return Math.max(expiryMs(delegation.expiresAt) - renewalLeadMs(delegation), nativeMinimumRenewAt(delegation)) + Math.max(0, Math.min(10_000, jitterMs));
}

export function nativeRetryDelay(error: unknown, attempt: number, remainingMs: number): number | null {
  const code = nativeCode(error);
  if (code === "RENEWAL_TOO_SOON") {
    const seconds = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
  }
  const backoff = Math.min(300_000, 15_000 * 2 ** Math.min(attempt, 5));
  const seconds = (error as { retryAfterSeconds?: unknown })?.retryAfterSeconds;
  // A 503's Retry-After adds a lower bound; it never removes the plan's 15 s floor.
  if (code === "TEMPORARILY_UNAVAILABLE" && typeof seconds === "number" && Number.isFinite(seconds)) {
    return Math.max(backoff, seconds * 1000);
  }
  // Unknown failures are still recoverable. Keep retrying with a capped delay,
  // including after the old delegation expires, and make the failure visible.
  void remainingMs;
  return backoff;
}

export function nativeCode(error: unknown): string | null {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
}

export function terminalRenewalError(error: unknown): boolean {
  return ["INVALID_GRANT", "CONSENT_REQUIRED", "ACCESS_DENIED", "SPACE_UNAVAILABLE"].includes(nativeCode(error) ?? "");
}

export interface NativeRenewalDeps {
  openkey: Pick<OpenKeyNative, "renew" | "current">;
  tcw: TinyCloudWeb;
  session: NativeSession;
  sessionStore: Pick<SessionStore, "setSession">;
  requestNonce: (address: string) => Promise<string>;
  verifySession: (siwe: string, signature: string) => Promise<Verified>;
  install: (session: NativeSession, tcw: TinyCloudWeb, isCurrent: () => boolean) => Promise<void>;
  /** TC-4601: renew a leased grant through the node and reissue the bearer (openkeyNative.ts nativeRenewalServices). */
  renewLeased?: (session: NativeSession, tcw: TinyCloudWeb, isCurrent: () => boolean) => Promise<LeasedRenewal>;
  activate?: NativeActivation;
  onTerminal: (message: string, revoke: boolean) => void;
  onStorage: (message: string) => void;
  onUnavailable?: (message: string) => void;
  saveBusy?: () => boolean;
  whenSaveIdle?: () => Promise<void>;
  recoverPendingSave?: () => void;
  now?: () => number;
  jitter?: () => number;
}

export class NativeRenewal {
  private session: NativeSession;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flight: Promise<void> | null = null;
  private activation: Promise<void> | null = null;
  private pendingInstall: NativeSession | null = null;
  private retryAttempt = 0;
  private retryNotBefore = 0;
  private stopped = false;
  private ended = false;
  private generation = 0;
  private renewAtOverride: number | null = null;
  private readonly now: () => number;
  private readonly saveBusy: () => boolean;
  private readonly whenSaveIdle: () => Promise<void>;
  private readonly recoverPendingSave: () => void;

  constructor(private readonly deps: NativeRenewalDeps) {
    this.session = deps.session;
    this.now = deps.now ?? Date.now;
    this.saveBusy = deps.saveBusy ?? voiceNoteSaveBusy;
    this.whenSaveIdle = deps.whenSaveIdle ?? whenVoiceNoteSavesIdle;
    this.recoverPendingSave = deps.recoverPendingSave ?? schedulePendingVoiceNotesRecovery;
  }

  start(renewAtOverride?: number): void {
    this.renewAtOverride = renewAtOverride ?? null;
    if (this.deps.activate) {
      const active = () => !this.stopped;
      this.activation = Promise.resolve().then(() => this.deps.activate?.(active)).catch((error: unknown) => {
        if (!active()) return;
        logSession("restore", "failed", error);
        if (terminalRenewalError(error)) {
          this.endSession(true);
        } else {
          this.deps.onUnavailable?.("Couldn't confirm TinyCloud access. Your local copy is still available.");
        }
      });
    }
    this.schedule(this.nextRenewAt());
  }
  stop(): void { this.stopped = true; this.generation++; if (this.timer) clearTimeout(this.timer); this.timer = null; }
  async resume(): Promise<void> {
    if (this.ended) return;
    this.stopped = false;
    this.generation++;
    const generation = this.generation;
    this.flight = null;
    try {
      const current = await this.deps.openkey.current();
      if (this.stopped || generation !== this.generation) return;
      if (current && current.delegation.delegationCid !== this.session.delegation.delegationCid) {
        this.pendingInstall = current;
        this.retryNotBefore = 0;
      }
    } catch (error) {
      if (this.stopped || generation !== this.generation) return;
      if (nativeCode(error) === "STORAGE") this.deps.onStorage(NATIVE_STORAGE_MESSAGE);
    }
    this.schedule(this.pendingInstall ? this.now() : Math.max(this.nextRenewAt(), this.retryNotBefore));
  }
  private nextRenewAt(): number { return Math.min(this.renewAt(this.deps.jitter?.() ?? Math.random() * 10_000), this.renewAtOverride ?? Infinity); }
  private renewAt(jitterMs = 0): number {
    return nativeSessionLeased(this.session) ? leasedRenewAt(this.session, jitterMs) : nativeRenewAt(this.session, jitterMs);
  }
  /** When the held grant stops carrying authority (TC-4601: a leased grant's node-confirmed end). */
  private end(): number { return nativeEffectiveEndMs(this.session); }
  /** Let live grants serve reads while renewal runs. Expired grants still wait for renewal. */
  async beforeInvocation(readOnly: boolean): Promise<void> {
    if (this.activation) await this.activation;
    const renewal = this.check();
    if (!readOnly || this.stopped || this.now() >= this.end()) await renewal;
    else void renewal.catch(() => {});
    if (this.stopped) throw new Error("OpenKey session is signed out");
  }

  /** Foreground and guarded TinyCloud calls use the same single flight as the timer. */
  check(_force = false): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("OpenKey session is signed out"));
    if (this.now() < this.retryNotBefore) {
      return this.now() >= this.end()
        ? Promise.reject(new Error("OpenKey renewal is temporarily unavailable")) : Promise.resolve();
    }
    if (this.retryNotBefore === 0 && this.now() < Math.min(this.renewAt(), this.renewAtOverride ?? Infinity) && !this.pendingInstall) return Promise.resolve();
    if (!this.flight) {
      const generation = this.generation;
      const flight = this.run(generation).finally(() => { if (this.flight === flight) this.flight = null; });
      this.flight = flight;
    }
    // A save's next part must be able to use the old, still-valid graph while
    // network renewal and the deferred install continue in the background.
    if (this.saveBusy() && this.now() < this.end() - 60_000) return Promise.resolve();
    return this.flight.then(() => {
      if (this.now() >= this.end()) {
        throw new Error("OpenKey renewal is temporarily unavailable");
      }
    });
  }
  /**
   * Renews at once, whatever the schedule, for a session the backend refused: joins a renewal in flight, else starts
   * one. Inside OpenKey's minimum renewal interval, or while a failed renewal waits to retry, it renews nothing.
   */
  renewNow(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("OpenKey session is signed out"));
    if (!this.flight) {
      if (this.now() < Math.max(this.retryNotBefore, nativeMinimumRenewAt(this.session.delegation))) return Promise.resolve();
      const generation = this.generation;
      const flight = this.run(generation).finally(() => { if (this.flight === flight) this.flight = null; });
      this.flight = flight;
    }
    return this.flight;
  }

  private endSession(revoke: boolean): void {
    this.ended = true;
    this.stop();
    this.deps.onTerminal(NATIVE_SESSION_ENDED_MESSAGE, revoke);
  }

  private schedule(at: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.check().catch(() => {}); }, Math.max(0, at - this.now()));
  }

  /**
   * TC-4601: a leased grant is renewed by the node, not OpenKey (whose renew refuses it): restore the live session
   * through the admitted lease and reissue the backend bearer. Failures reach run()'s classification: a lease the node
   * or backend no longer honours is terminal, an outage retries.
   */
  private async runLeased(active: () => boolean): Promise<void> {
    if (!this.deps.renewLeased) throw Object.assign(new Error("This delegation uses node renewal."), { code: "CONSENT_REQUIRED" });
    logSession("renew", "start");
    const renewed = await this.deps.renewLeased(this.session, this.deps.tcw, active);
    if (!active()) return;
    if (renewed.verified.address.toLowerCase() !== this.session.delegation.address?.toLowerCase()) {
      throw new Error("Backend verified a different OpenKey account");
    }
    rememberLeasedEnd(this.session.delegation.delegationCid, renewed.effectiveEndMs, this.now(), this.now() + renewed.verified.expiresIn * 1000);
    this.deps.sessionStore.setSession(renewed.verified.token, renewed.verified.expiresIn, renewed.verified.address);
    this.retryAttempt = 0;
    this.retryNotBefore = 0;
    this.renewAtOverride = null;
    const nextAt = this.nextRenewAt();
    logSession("renew", "done");
    console.info("[OpenKey native] renewal", { code: "OK", mode: "leased", effectiveEnd: new Date(renewed.effectiveEndMs).toISOString(), nextSchedule: new Date(nextAt).toISOString() });
    this.schedule(nextAt);
  }

  private async run(generation: number): Promise<void> {
    const active = () => !this.stopped && generation === this.generation;
    try {
      if (this.activation) await this.activation;
      if (!active()) return;
      if (!this.pendingInstall && nativeSessionLeased(this.session)) {
        await this.runLeased(active);
        return;
      }
      if (!this.pendingInstall) {
        let nonce: string | undefined;
        try { nonce = await this.deps.requestNonce(this.session.delegation.address!); }
        catch { /* A backend outage must not block OpenKey renewal. */ }
        if (!active()) return;
        logSession("renew", "start");
        this.pendingInstall = await this.deps.openkey.renew(nonce ? { siweNonce: nonce } : {});
        if (!active()) return;
      }
      const next = this.pendingInstall;
      const current = this.session.delegation;
      if (next.delegation.address?.toLowerCase() !== current.address?.toLowerCase()
        || next.delegation.chainId !== current.chainId || next.delegation.spaceId !== current.spaceId) {
        this.endSession(true);
        return;
      }
      const forceAt = this.end() - 60_000;
      if (this.saveBusy() && this.now() < forceAt) {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.whenSaveIdle(),
            new Promise<void>((resolve) => { deadline = setTimeout(resolve, Math.max(0, forceAt - this.now())); }),
          ]);
        } finally { if (deadline) clearTimeout(deadline); }
      }
      if (!active()) return;
      const forced = this.saveBusy();
      await this.deps.install(next, this.deps.tcw, active);
      if (!active()) return;
      this.session = next;
      this.pendingInstall = null;
      this.renewAtOverride = null;
      if (forced) void this.whenSaveIdle().then(() => this.recoverPendingSave());
      const verified = await this.deps.verifySession(next.delegation.siwe!, next.delegation.signature!);
      if (!active()) return;
      if (verified.address.toLowerCase() !== next.delegation.address?.toLowerCase()) {
        throw new Error("Backend verified a different OpenKey account");
      }
      this.deps.sessionStore.setSession(verified.token, verified.expiresIn, verified.address);
      this.retryAttempt = 0;
      this.retryNotBefore = 0;
      if (!active()) return;
      const nextAt = this.nextRenewAt();
      logSession("renew", "done");
      console.info("[OpenKey native] renewal", { code: "OK", expiresAt: next.delegation.expiresAt, nextSchedule: new Date(nextAt).toISOString() });
      this.schedule(nextAt);
    } catch (error) {
      if (!active()) return;
      if (terminalRenewalError(error)) {
        logSession("renew", "failed", error);
        console.warn("[OpenKey native] renewal", { code: nativeCode(error), expiresAt: this.session.delegation.expiresAt, nextSchedule: null });
        // OpenKey clears terminal grants itself. A refused TinyCloud install still needs a native revoke, and so does a
        // leased grant whose renewal ended (OpenKey still holds its refresh token).
        this.endSession(this.pendingInstall !== null || nativeSessionLeased(this.session));
      } else if (nativeCode(error) === "STORAGE") {
        this.deps.onStorage(NATIVE_STORAGE_MESSAGE);
        this.retryNotBefore = this.now() + 15_000;
        console.warn("[OpenKey native] renewal", { code: "STORAGE", expiresAt: this.session.delegation.expiresAt, nextSchedule: new Date(this.retryNotBefore).toISOString() });
        this.schedule(this.retryNotBefore);
      } else {
        const remaining = this.end() - this.now();
        const delay = nativeRetryDelay(error, this.retryAttempt++, remaining);
        this.deps.onUnavailable?.(NATIVE_RENEWAL_UNAVAILABLE_MESSAGE);
        this.retryNotBefore = this.now() + (delay ?? 15_000);
        console.warn("[OpenKey native] renewal", { code: nativeCode(error) ?? "UNEXPECTED", expiresAt: this.session.delegation.expiresAt, nextSchedule: new Date(this.retryNotBefore).toISOString() });
        this.schedule(this.retryNotBefore);
      }
    }
  }
}

/** Intercept native KV/SQL calls at the last boundary before the SDK invocation. */
export function guardNativeTinyCloudCalls(tcw: TinyCloudWeb, renewal: NativeRenewal): TinyCloudWeb {
  // Each handle is an accessor, including handles retained by putAudio or
  // returned by db()/withPrefix(). Never bind a service from a retired graph.
  const wrap = (resolve: () => object, graph: () => object): object => new Proxy({}, {
    get(_target, key) {
      const target = resolve();
      const value = Reflect.get(target, key, target) as unknown;
      if (value && typeof value === "object") return wrap(() => {
        const current = resolve();
        return Reflect.get(current, key, current) as object;
      }, graph);
      if (typeof value !== "function") return value;
      if (key === "db" || key === "withPrefix") return (...args: unknown[]) => wrap(() => {
        const current = resolve();
        return (Reflect.get(current, key, current) as (...args: unknown[]) => object).apply(current, args);
      }, graph);
      return async (...args: unknown[]) => {
        const readOnly = key === "get" || key === "list" || key === "head"
          || (key === "query" && typeof args[0] === "string" && /^\s*SELECT\b/i.test(args[0]));
        await renewal.beforeInvocation(readOnly);
        let invokedGraph = graph();
        const invoke = () => {
          const current = resolve();
          return (Reflect.get(current, key, current) as (...args: unknown[]) => unknown).apply(current, args);
        };
        // The 2.11 context throws this exact message from assertActive().
        // An in-flight fetch instead becomes an ABORTED service result when
        // retire() aborts the graph's controller. A caller's own abort is not
        // a session handoff, so require the root service to have changed.
        const retired = (failure: unknown): boolean => {
          if (graph() === invokedGraph) return false;
          const detail = failure && typeof failure === "object" && "error" in failure ? failure.error : failure;
          if (!detail || typeof detail !== "object") return false;
          const candidate = detail as { message?: unknown; code?: unknown; name?: unknown; cause?: unknown };
          return candidate.message === "Service graph has been retired by session replacement."
            || candidate.code === "ABORTED"
            || candidate.name === "AbortError"
            || (candidate.cause !== undefined && retired(candidate.cause));
        };
        const putOptions = args[2] && typeof args[2] === "object"
          ? args[2] as { ifMatch?: unknown; ifNoneMatch?: unknown; prefix?: unknown; signal?: AbortSignal }
          : undefined;
        const callerAborted = () => args.some((arg) => {
          if (!arg || typeof arg !== "object" || !("signal" in arg)) return false;
          const signal = (arg as { signal?: AbortSignal }).signal;
          return signal?.aborted === true;
        });
        const safeToReplay = readOnly || (key === "put" && typeof args[0] === "string" && /\/p\/\d+$/.test(args[0])
            && !putOptions?.ifMatch && !putOptions?.ifNoneMatch && !putOptions?.prefix);
        for (let attempt = 0; attempt < 3; attempt++) {
          invokedGraph = graph();
          try {
            const result = await invoke();
            if (!retired(result)) return result;
            if (!safeToReplay || callerAborted()) return result;
          } catch (error) {
            if (!retired(error)) throw error;
            if (!safeToReplay || callerAborted()) throw error;
          }
          await renewal.beforeInvocation(false);
        }
        throw new Error("TinyCloud session changed during the request. Please try again.");
      };
    },
  });
  return new Proxy(tcw, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if ((key === "kv" || key === "sql" || key === "capabilities") && value && typeof value === "object") {
        const graph = () => Reflect.get(target, key, target) as object;
        return wrap(graph, graph);
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
