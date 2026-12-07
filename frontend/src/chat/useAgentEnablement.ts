import { createContext, createElement, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type React from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { SessionStore } from "@tinyboilerplate/client";
import {
  AgentOwnerMismatchError, AgentSessionError, clearAgentSessionCache, ensureAgentSession,
  revokeMcpGrants, validGrantCids,
  isActiveAgentBundle, mintMcpSessionViaFreshSignIn,
  type AgentSessionStatus, type AgentSessionSnapshot, type McpSessionGrant,
} from "../lib/agentDelegation";
import type { AgentDelegationErrorCode } from "../lib/agentChatApi";
import { openKeyOwnerSignerOnce, type StepUpConnect } from "../apps/stepUp";
import { isReadOnlySession } from "../lib/replication/readOnlyAccountProvider";

/** Connect failure copy. Shows the server's stable error code, never its free-text detail. */
export function connectErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") return "Passkey sign was cancelled. Try connecting again.";
  if (error instanceof AgentOwnerMismatchError) return error.message;
  const code = error instanceof AgentSessionError ? error.code : null;
  if (code === "delegation_expiry_too_long") {
    return "The agent grant was rejected because it lasts longer than 30 days (delegation_expiry_too_long). Check that your device clock is correct, then try again.";
  }
  return code
    ? `Failed to connect private agent access (${code}). Please try again.`
    : "Failed to connect private agent access. Please try again.";
}

export type AgentCapability = "probing" | "unavailable" | "available" | "enabled";
export interface PrivateAgentAccess { active: boolean; revision: string | null; generation: number }
export interface AgentSessionProbe {
  capability: AgentCapability;
  status: AgentSessionStatus | null;
  revision: string | null;
  probeFailed: boolean;
  /** The MCP service DID when the backend serves this account through the MCP; absent otherwise (or when the probe could not tell). */
  mcpServiceDid?: string;
  /** The ids of the grants the backend accepted, for the owner's revoke; empty when the backend holds none or none is a valid id. */
  mcpGrantCids?: string[];
}
export interface AgentAccessState extends AgentSessionProbe {
  enableError: string | null;
  enabling: boolean;
  disconnecting: boolean;
  reconnectReason: AgentDelegationErrorCode | "delegation_stale" | null;
  silentlyEnabled: boolean;
}
export function agentAccessStatusLabel(state: Pick<AgentAccessState, "capability" | "status" | "reconnectReason" | "disconnecting" | "probeFailed">): string {
  if (state.disconnecting) return "Disconnecting…";
  if (state.capability === "probing") return "Checking…";
  if (state.capability === "enabled") return "Connected";
  if (state.capability === "unavailable") return state.probeFailed ? "Agent unavailable" : "Disconnected";
  if (state.status === null && state.reconnectReason === "delegation_unverified") return "Access could not be verified";
  if (state.status === null) return "Access status unknown";
  return "Disconnected";
}
export interface UseAgentEnablementOptions {
  backendUrl: string;
  sessionStore: SessionStore;
  tcw: TinyCloudWeb;
  appName: string;
  openkeyHost: string;
  tinycloudHosts?: string[];
  /**
   * When false, the provider stays idle and makes zero GET /api/agent/session calls
   * (e.g. while the user is on Feed, Capture, Bots, or Apps). Defaults to true.
   */
  active?: boolean;
  _mint?: (tcw: TinyCloudWeb, snapshot?: AgentSessionSnapshot) => Promise<McpSessionGrant>;
  /** Test-only seam: override the OpenKey connect step a Disconnect from a restored session signs with. */
  _ownerConnect?: StepUpConnect;
}

export async function probeAgentSession(backendUrl: string, token: string): Promise<AgentSessionProbe> {
  try {
    const res = await fetch(`${backendUrl.replace(/\/$/, "")}/api/agent/session`, {
      method: "GET", headers: { Authorization: `Bearer ${token}`, "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok) return {
      capability: res.status === 401 ? "available" : "unavailable",
      status: null,
      revision: null,
      // A missing route means the agent feature is disabled; other probe errors
      // must remain visible as backend failures.
      probeFailed: res.status !== 401 && res.status !== 404,
    };
    const body = await res.json() as AgentSessionSnapshot;
    const status = ["active", "expired", "stale", "none"].includes(body.status ?? "") ? body.status! : null;
    return {
      capability: isActiveAgentBundle(body) ? "enabled" : "available",
      status: status === "active" && !isActiveAgentBundle(body) ? "stale" : status,
      revision: typeof body.revision === "string" ? body.revision : null,
      probeFailed: false,
      mcpServiceDid: body.mcp?.serviceDid,
      mcpGrantCids: validGrantCids(body.mcp?.grantCids),
    };
  } catch { return { capability: "unavailable", status: null, revision: null, probeFailed: true }; }
}
/**
 * Tells the backend these grants are revoked, so it stops listing them for this owner. It is a hint the backend drops from
 * the owner's own row: a failure changes nothing (the id stays listed until a later Disconnect revokes it again, which the
 * node accepts), so it never fails a Disconnect.
 */
export async function forgetRevokedGrants(backendUrl: string, token: string, grantCids: readonly string[]): Promise<void> {
  try {
    await fetch(`${backendUrl.replace(/\/$/, "")}/api/agent/session/revoked`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/json" },
      body: JSON.stringify({ grantCids }),
    });
  } catch { /* the id stays listed */ }
}
export async function probeAgentCapability(backendUrl: string, token: string): Promise<AgentCapability> {
  return (await probeAgentSession(backendUrl, token)).capability;
}

const AGENT_PROBE_INTERVAL_MS = 60_000;
const AGENT_PROBE_MAX_BACKOFF_MS = 5 * 60_000;
/** The first retry after a failed probe is quick: a single timeout is usually a slow answer, not an outage. */
const AGENT_PROBE_FIRST_RETRY_MS = 10_000;

/** One account's controller is shared by Settings and the persistent chat runtime. */
export function createAgentAccessController(opts: UseAgentEnablementOptions) {
  const agentEnabledRef = { current: false }; // Route availability, including public-only access.
  const activeThreadIdRef = { current: null as string | null };
  const privateAccessRef = { current: { active: false, revision: null, generation: 0 } as PrivateAgentAccess };
  let active = opts.active ?? true;
  let state: AgentAccessState = { capability: "probing", status: null, revision: null, probeFailed: false, enableError: null,
    enabling: false, disconnecting: false, reconnectReason: null, silentlyEnabled: false };
  const listeners = new Set<() => void>();
  let operation = 0;
  let probeSequence = 0;
  let disposed = false;
  let initialProbeSettled = false;
  let routeDisabled = false;
  let ceremony: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let replacementPending = false;
  let signalChange = () => {};
  let pollTimer: number | undefined;
  let listening = false;
  let consecutiveProbeFailures = 0;
  const update = (patch: Partial<AgentAccessState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const clearPollTimer = () => {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  };
  const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";
  const isOnline = () => typeof window === "undefined" || window.navigator?.onLine !== false;
  const markOffline = () => {
    probeSequence++;
    clearPollTimer();
    initialProbeSettled = true;
    update({ capability: "unavailable", status: null, revision: null, probeFailed: false, reconnectReason: null });
  };
  const scheduleProbe = (probeFailed?: boolean) => {
    clearPollTimer();
    // Do not poll in the background when inactive, hidden, offline, or when /api/agent/session returned 404.
    if (!active || !listening || !isVisible() || !isOnline() || routeDisabled) return;
    if (probeFailed !== undefined) consecutiveProbeFailures = probeFailed ? consecutiveProbeFailures + 1 : 0;
    const delay = consecutiveProbeFailures === 1 ? AGENT_PROBE_FIRST_RETRY_MS
      : consecutiveProbeFailures > 1
        ? Math.min(AGENT_PROBE_INTERVAL_MS * 2 ** consecutiveProbeFailures, AGENT_PROBE_MAX_BACKOFF_MS)
        : AGENT_PROBE_INTERVAL_MS;
    pollTimer = window.setTimeout(() => {
      pollTimer = undefined;
      if (active && isVisible() && isOnline() && !routeDisabled) void refresh();
    }, delay);
  };
  const access = (enabled: boolean, revision: string | null) => {
    const old = privateAccessRef.current;
    if (old.active !== enabled || old.revision !== revision) {
      privateAccessRef.current = { active: enabled, revision, generation: old.generation + 1 };
    }
  };
  const apply = (result: AgentSessionProbe) => {
    access(result.capability === "enabled", result.revision);
    agentEnabledRef.current = result.capability === "enabled" || result.capability === "available";
    initialProbeSettled = true;
    routeDisabled = result.capability === "unavailable" && !result.probeFailed;
    update({ ...result, reconnectReason: result.status === "expired" ? "delegation_expired"
      : result.status === "stale" ? "delegation_stale" : null });
  };
  const refresh = async () => {
    if (replacementPending || stopping) { scheduleProbe(); return; }
    if (!isOnline()) { markOffline(); return; }
    const currentOperation = operation;
    const sequence = ++probeSequence;
    const token = opts.sessionStore.getToken();
    const result = token ? await probeAgentSession(opts.backendUrl, token)
      : { capability: "unavailable" as const, status: null, revision: null, probeFailed: false };
    if (!disposed && currentOperation === operation && sequence === probeSequence) {
      apply(result);
      if (token && !routeDisabled) scheduleProbe(result.probeFailed);
      else clearPollTimer();
    }
  };
  const setActive = (next: boolean) => {
    if (disposed || active === next) return;
    active = next;
    if (!active) {
      clearPollTimer();
      return;
    }
    if (!routeDisabled && listening) void refresh();
  };
  const waitForInitialProbe = (signal: AbortSignal): Promise<void> => {
    if (initialProbeSettled || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        listeners.delete(onChange);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const onChange = () => {
        if (state.capability !== "probing") finish();
      };
      listeners.add(onChange);
      signal.addEventListener("abort", finish, { once: true });
      onChange();
    });
  };
  const invalidate = () => {
    operation++;
    probeSequence++;
    clearAgentSessionCache();
    access(false, null);
  };
  const onEnable = (): Promise<void> => {
    if (ceremony) return ceremony;
    if (stopping || disposed) return stopping ?? Promise.resolve();
    const currentOperation = ++operation;
    const isCurrent = () => !disposed && currentOperation === operation;
    routeDisabled = false;
    update({ enabling: true, enableError: null });
    ceremony = (async () => {
      try {
        await ensureAgentSession({
          tcw: opts.tcw, backendUrl: opts.backendUrl, getToken: () => opts.sessionStore.getToken(),
          force: true, isCurrent,
          beforeReplace: () => {
            replacementPending = true;
            probeSequence++;
            access(false, null);
            update({ capability: "available", status: null, revision: null, probeFailed: false });
            signalChange();
          },
          _mint: opts._mint ?? ((_tcw, snapshot) => {
            const serviceDid = snapshot?.mcp?.serviceDid;
            if (!serviceDid) throw new Error("Private agent access is not configured for this account.");
            return mintMcpSessionViaFreshSignIn({
              appName: opts.appName, openkeyHost: opts.openkeyHost, tinycloudHosts: opts.tinycloudHosts,
              sessionAddress: opts.tcw.address(), serviceDid,
            });
          }),
        });
        replacementPending = false;
        if (isCurrent()) { signalChange(); await refresh(); }
      } catch (error) {
        replacementPending = false;
        if (isCurrent()) {
          signalChange();
          // Cancellation/mint failure leaves the old server bundle untouched.
          await refresh();
          if (isCurrent()) update({ enableError: connectErrorMessage(error) });
        }
      } finally { ceremony = null; update({ enabling: false }); }
    })();
    return ceremony;
  };
  const onDisconnect = (): Promise<void> => {
    if (stopping) return stopping;
    const wasEnabled = state.capability === "enabled";
    invalidate(); // Synchronous: neither old browser results nor old ceremonies can win.
    const currentOperation = operation;
    update({ capability: agentEnabledRef.current ? "available" : "unavailable", status: null,
      revision: null, probeFailed: false, disconnecting: true, enableError: null, reconnectReason: null });
    signalChange();
    stopping = (async () => {
      let failure = "Couldn't confirm the disconnect. Try again.";
      try {
        const token = opts.sessionStore.getToken();
        if (!token) { failure = "You're signed out, so we couldn't confirm the disconnect. Sign in and try again."; throw new Error(failure); }
        let serviceDid = state.mcpServiceDid;
        if (!serviceDid) {
          const probed = await probeAgentSession(opts.backendUrl, token);
          serviceDid = probed.mcpServiceDid;
        }
        if (!serviceDid) throw new Error(failure);
        // The MCP cannot revoke a grant itself; the owner revokes it on the node from this session, and the status below is
        // read back from the MCP, so "Disconnected" is only shown once the MCP can no longer use the grant.
        // A connect whose grant is already on the wire cannot be cancelled: let it land first so it gets revoked too. Before that
        // point an invalidated connect posts nothing, and waiting on a sign-in popup could hang Disconnect.
        let grantCids = state.mcpGrantCids;
        if (ceremony && replacementPending) {
          await ceremony.catch(() => {});
          // That connect added a grant, so the ids held here may be missing it: read the current ones.
          grantCids = (await probeAgentSession(opts.backendUrl, token)).mcpGrantCids;
        }
        // A restored session's wallet cannot sign: the owner's OpenKey signs each revocation (one approval per grant, one
        // connect for all). A session from a sign-in signs with its own wallet and asks for nothing.
        const ownerSign = isReadOnlySession(opts.tcw) ? openKeyOwnerSignerOnce(opts.tcw, opts._ownerConnect) : undefined;
        const revoked = await revokeMcpGrants(opts.tcw, serviceDid, grantCids, {
          ownerSign,
          onRevoked: cid => forgetRevokedGrants(opts.backendUrl, token, [cid]),
        });
        // Access that was connected but matched no grant means the match missed it: not a disconnect.
        if (revoked === 0 && wasEnabled) throw new Error(failure);
        const readBack = await probeAgentSession(opts.backendUrl, token);
        if (readBack.capability === "enabled" || readBack.status === null) throw new Error(failure);
        if (!disposed && operation === currentOperation) apply(readBack);
      } catch {
        if (operation === currentOperation) update({ status: null, enableError: failure });
      } finally {
        stopping = null;
        update({ disconnecting: false });
        signalChange();
        scheduleProbe();
      }
    })();
    return stopping;
  };
  const onDelegationError = (code: AgentDelegationErrorCode) => {
    // The backend reports missing access on every public-only turn. When this
    // browser already knows access is off (never connected or disconnected),
    // keep the Connect copy rather than announcing a reconnect.
    const knownOff = state.capability === "available" && state.status === "none";
    if (knownOff && (code === "delegation_required" || code === "delegation_unverified")) return;
    invalidate();
    routeDisabled = false;
    update({
      capability: "available",
      // A failed check is unknown, not stale: Settings shows "could not be verified".
      status: code === "delegation_expired" ? "expired" : code === "delegation_unverified" ? null : "stale",
      probeFailed: false,
      reconnectReason: code,
    });
    scheduleProbe();
  };
  return {
    agentEnabledRef, activeThreadIdRef, privateAccessRef, refresh, setActive, waitForInitialProbe, onEnable, onDisconnect, onDelegationError,
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** Notification carries no grants or state; receiving tabs always ask the server. */
    listen: () => {
      disposed = false;
      if (typeof window === "undefined") return () => {};
      listening = true;
      const key = `tinychat-agent-access:${opts.backendUrl.replace(/\/$/, "")}:${opts.tcw.address()?.toLowerCase()}`;
      const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(key);
      signalChange = () => {
        channel?.postMessage("changed");
        if (!channel) window.localStorage.setItem(key, `${Date.now()}:${Math.random()}`);
      };
      const changed = () => {
        invalidate();
        routeDisabled = false;
        update({ status: null, capability: "available", probeFailed: false });
        if (active) void refresh();
      };
      const storage = (event: StorageEvent) => { if (event.key === key) changed(); };
      const focus = () => { if (active && !routeDisabled) void refresh(); };
      const online = () => { routeDisabled = false; if (active) void refresh(); };
      const offline = () => { markOffline(); };
      const visible = () => {
        if (document.visibilityState === "visible") {
          if (active && !routeDisabled) void refresh();
        } else {
          clearPollTimer();
        }
      };
      if (channel) channel.onmessage = changed;
      window.addEventListener("storage", storage);
      window.addEventListener("focus", focus);
      window.addEventListener("online", online);
      window.addEventListener("offline", offline);
      document.addEventListener("visibilitychange", visible);
      if (!isOnline()) markOffline();
      return () => {
        listening = false;
        clearPollTimer();
        signalChange = () => {};
        channel?.close();
        window.removeEventListener("storage", storage);
        window.removeEventListener("focus", focus);
        window.removeEventListener("online", online);
        window.removeEventListener("offline", offline);
        document.removeEventListener("visibilitychange", visible);
      };
    },
    dispose: () => {
      listening = false;
      clearPollTimer();
      if (!initialProbeSettled) {
        initialProbeSettled = true;
        update({ capability: "unavailable" });
      }
      invalidate();
      disposed = true;
      agentEnabledRef.current = false;
      listeners.clear();
    },
  };
}
export type AgentAccessController = ReturnType<typeof createAgentAccessController>;
export type UseAgentEnablementResult = AgentAccessState & Pick<AgentAccessController, "onEnable" | "onDisconnect" | "onDelegationError">;
const AgentAccessContext = createContext<AgentAccessController | null>(null);

export function AgentAccessProvider(props: UseAgentEnablementOptions & { children: React.ReactNode }) {
  const account = props.tcw.address()?.toLowerCase();
  const isActive = props.active ?? true;
  const controller = useMemo(() => createAgentAccessController({ ...props, active: isActive }), [props.tcw, props.backendUrl, props.sessionStore, account]);
  useEffect(() => {
    const unlisten = controller.listen();
    if (isActive) void controller.refresh();
    return () => { unlisten(); controller.dispose(); };
  }, [controller]);
  useEffect(() => {
    controller.setActive(isActive);
  }, [controller, isActive]);
  return createElement(AgentAccessContext.Provider, { value: controller }, props.children);
}
export function useAgentAccess() {
  const controller = useContext(AgentAccessContext);
  if (!controller) throw new Error("AgentAccessProvider is required.");
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  return { ...controller, ...state };
}
