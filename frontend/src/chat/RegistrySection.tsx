// TC-3892: Settings -> Where your data lives.
// Shows the owner's verified location-registry v2 record, lets them change node hosts via
// OpenKey.requestRegistryChange (when available), lists verified recent changes, and offers
// server-built Undo / Restore via OpenKey.requestRegistryUndo({ historyId }).
import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCwIcon, RotateCcwIcon, ServerIcon, Undo2Icon } from "lucide-react";
import type { LocationRecordV2 } from "@tinycloud/sdk-core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import {
  createLocalNodeDesktopClient,
  type LocalNodeAction,
  type LocalNodeDesktopClient,
  type LocalNodeDesktopStatus,
} from "@/lib/localNodeDesktop";
import { spaceDisplayName } from "@/lib/registryConsent/preview";
import {
  canonicalizeRegistryChangeRequest,
  countRecordChanges,
  createRegistryEditorAdapter,
  displayCanonicalHost,
  formatRegistryDate,
  type RegistryChangeClientLike,
  type RegistryChangeHistoryEntry,
  type RegistryEditorAdapter,
} from "@/lib/registryEditor/adapter";
import { REGISTRY_EDITOR_COPY } from "@/lib/registryEditor/copy";

export interface RegistrySectionProps {
  did: string | null;
  openkey?: RegistryChangeClientLike | null;
  openkeyHost?: string;
  tcw?: TinyCloudWeb | null;
  /** Injectable adapter for tests. */
  adapter?: RegistryEditorAdapter;
  /** Injectable desktop local-node bridge for tests. */
  desktopNodeClient?: LocalNodeDesktopClient | null;
}

type ActiveNodeTransport = "loopback" | "lan-https" | "remote-https" | "hosted";

interface ActiveNodeView {
  url: string;
  transport: ActiveNodeTransport;
  latencyMs?: number;
}

function classifyHostTransport(url: string): ActiveNodeTransport {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]") {
      return "loopback";
    }
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".local.tinycloud.link")) {
      return "lan-https";
    }
    if (parsed.origin === "https://node.tinycloud.xyz" || parsed.origin === "https://tee.node.tinycloud.xyz") {
      return "hosted";
    }
  } catch {
    // Fall through to remote-https.
  }
  return "remote-https";
}

function transportLabel(transport: ActiveNodeTransport): string {
  switch (transport) {
    case "loopback":
      return "Mac / Local Node";
    case "lan-https":
      return "LAN HTTPS";
    case "remote-https":
      return "Remote HTTPS";
    case "hosted":
      return "TinyCloud Hosted";
  }
}

function readActiveNode(tcw: TinyCloudWeb | null | undefined): ActiveNodeView | null {
  if (!tcw) return null;
  const candidate = tcw as unknown as {
    activeNodeInfo?: { url?: unknown; transport?: unknown; latencyMs?: unknown } | null;
    hosts?: readonly string[];
  };
  const info = candidate.activeNodeInfo;
  if (info && typeof info.url === "string" && info.url.length > 0) {
    const transport =
      info.transport === "loopback" ||
      info.transport === "lan-https" ||
      info.transport === "remote-https" ||
      info.transport === "hosted"
        ? info.transport
        : classifyHostTransport(info.url);
    return {
      url: info.url,
      transport,
      ...(typeof info.latencyMs === "number" && Number.isFinite(info.latencyMs) ? { latencyMs: info.latencyMs } : {}),
    };
  }
  const fallbackHost = candidate.hosts?.[0];
  if (typeof fallbackHost === "string" && fallbackHost.length > 0) {
    return { url: fallbackHost, transport: classifyHostTransport(fallbackHost) };
  }
  return null;
}

type RecordState =
  | { phase: "loading" }
  | { phase: "found"; record: LocationRecordV2 }
  | { phase: "missing" }
  | { phase: "error" };

type HistoryState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "loaded"; entries: RegistryChangeHistoryEntry[] }
  | { phase: "error" };

interface EditDraft {
  /** Editable host URLs indexed by space URI (first member URL per space). */
  spaceUrls: Record<string, string>;
  /** Fallback node URLs when a record has nodes but no spaces. */
  nodeUrls: string[];
  /** Editable encryption node URL, or "" for Not set (`null`). */
  encryptionUrl: string;
}

type PendingRestore = {
  mode: "undo" | "restore";
  entry: RegistryChangeHistoryEntry;
};

function buildEditDraft(record: LocationRecordV2): EditDraft {
  const urlByDid = new Map(record.nodes.map((node) => [node.did, node.url]));
  const spaceUrls: Record<string, string> = {};
  for (const space of record.spaces) {
    const primaryDid = space.nodes[0]?.did;
    spaceUrls[space.space] = primaryDid ? (urlByDid.get(primaryDid) ?? "") : "";
  }
  const encryptionUrl = record.encryptionNode ? (urlByDid.get(record.encryptionNode) ?? "") : "";
  return {
    spaceUrls,
    nodeUrls: record.nodes.map((node) => node.url),
    encryptionUrl,
  };
}

export function RegistrySection(props: RegistrySectionProps) {
  const { did, openkey, openkeyHost, tcw, adapter: injectedAdapter, desktopNodeClient: injectedDesktopClient } = props;
  const adapter = useMemo(
    () => injectedAdapter ?? createRegistryEditorAdapter({ openkey, openkeyHost }),
    [injectedAdapter, openkey, openkeyHost],
  );
  const desktopNodeClient = useMemo(
    () => (injectedDesktopClient !== undefined ? injectedDesktopClient : createLocalNodeDesktopClient()),
    [injectedDesktopClient],
  );
  const activeNode = useMemo(() => readActiveNode(tcw), [tcw]);

  const [recordState, setRecordState] = useState<RecordState>({ phase: "loading" });
  const [historyState, setHistoryState] = useState<HistoryState>({ phase: "idle" });
  const [reloadTick, setReloadTick] = useState(0);
  const [localNodeStatus, setLocalNodeStatus] = useState<LocalNodeDesktopStatus | null>(null);
  const [localNodeBusy, setLocalNodeBusy] = useState(false);
  const [localNodeError, setLocalNodeError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [pendingRestore, setPendingRestore] = useState<PendingRestore | null>(null);

  const reload = useCallback(() => {
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!did) {
      setRecordState({ phase: "missing" });
      setHistoryState({ phase: "idle" });
      return;
    }

    const controller = new AbortController();
    setRecordState({ phase: "loading" });

    void (async () => {
      try {
        const result = await adapter.readCurrentRecord(did, controller.signal);
        if (controller.signal.aborted) return;
        if (result.status === "found") {
          setRecordState({ phase: "found", record: result.record });
        } else if (result.status === "missing") {
          setRecordState({ phase: "missing" });
        } else {
          setRecordState({ phase: "error" });
        }
      } catch {
        if (!controller.signal.aborted) {
          setRecordState({ phase: "error" });
        }
      }
    })();

    if (adapter.canEdit || adapter.canUndo) {
      setHistoryState({ phase: "loading" });
      void (async () => {
        try {
          const result = await adapter.fetchHistory(did, controller.signal);
          if (controller.signal.aborted) return;
          if (result.status === "ok") {
            setHistoryState({ phase: "loaded", entries: result.history });
          } else {
            setHistoryState({ phase: "error" });
          }
        } catch {
          if (!controller.signal.aborted) {
            setHistoryState({ phase: "error" });
          }
        }
      })();
    } else {
      setHistoryState({ phase: "idle" });
    }

    return () => controller.abort();
  }, [adapter, did, reloadTick]);

  useEffect(() => {
    if (!desktopNodeClient) {
      setLocalNodeStatus(null);
      return;
    }
    let cancelled = false;
    void desktopNodeClient
      .getStatus()
      .then((status) => {
        if (!cancelled) {
          setLocalNodeStatus(status);
          setLocalNodeError(status.error);
        }
      })
      .catch(() => {
        if (!cancelled) setLocalNodeStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [desktopNodeClient, reloadTick]);

  const controlLocalNode = async (action: LocalNodeAction) => {
    if (!desktopNodeClient || localNodeBusy) return;
    setLocalNodeBusy(true);
    setLocalNodeError(null);
    try {
      const next = await desktopNodeClient.control(action);
      setLocalNodeStatus(next);
      setLocalNodeError(next.error);
    } catch {
      setLocalNodeError("Could not update your local node right now.");
    } finally {
      setLocalNodeBusy(false);
    }
  };

  const record = recordState.phase === "found" ? recordState.record : null;
  const nodeUrlByDid = useMemo(
    () => new Map((record?.nodes ?? []).map((n) => [n.did, n.url])),
    [record],
  );
  const historyEntries = historyState.phase === "loaded" ? historyState.entries : [];
  const latestHistory = historyEntries[0] ?? null;
  const latestMatchesCurrent =
    record !== null && latestHistory !== null && latestHistory.newSequence === record.sequence;

  const openEditor = () => {
    if (!record) return;
    setDraft(buildEditDraft(record));
    setEditError(null);
    setStatusNotice(null);
    setEditing(true);
  };

  const cancelEditor = () => {
    setEditing(false);
    setDraft(null);
    setEditError(null);
  };

  const submitChange = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!record || !draft || submitting) return;
    setEditError(null);
    setStatusNotice(null);

    let canonicalRequest;
    try {
      const rawSpaces =
        record.spaces.length > 0
          ? record.spaces.map((space) => {
              const primaryUrl = draft.spaceUrls[space.space] ?? "";
              const additionalNodes = space.nodes
                .slice(1)
                .map((member) => {
                  const url = nodeUrlByDid.get(member.did);
                  return url ? { url, mode: member.mode } : null;
                })
                .filter((item): item is { url: string; mode: "read-write" | "read-only" } => item !== null);
              const primaryMode = space.nodes[0]?.mode ?? "read-write";
              return {
                space: space.space,
                nodes: [{ url: primaryUrl, mode: primaryMode }, ...additionalNodes],
              };
            })
          : undefined;

      // Send only nodes referenced by spaces or encryptionNode so moved-away/unreferenced hosts aren't kept or probed.
      const rawNodes =
        record.spaces.length > 0
          ? rawSpaces!.flatMap((s) => s.nodes.map((n) => ({ url: n.url })))
          : draft.nodeUrls.map((url) => ({ url }));

      canonicalRequest = canonicalizeRegistryChangeRequest(
        {
          nodes: rawNodes,
          ...(rawSpaces ? { spaces: rawSpaces } : {}),
          encryptionNode: draft.encryptionUrl.trim() === "" ? null : draft.encryptionUrl,
        },
        record.nodes,
      );
    } catch {
      setEditError(REGISTRY_EDITOR_COPY.invalidNodeUrl);
      return;
    }

    setSubmitting(true);
    try {
      const outcome = await adapter.requestChange(canonicalRequest);
      if (outcome.status === "published") {
        setEditing(false);
        setDraft(null);
        setStatusNotice({ tone: "ok", text: REGISTRY_EDITOR_COPY.changeSuccess });
        reload();
      }
    } catch {
      setEditError(REGISTRY_EDITOR_COPY.changeFailure);
    } finally {
      setSubmitting(false);
    }
  };

  const confirmRestore = async () => {
    if (!pendingRestore || submitting) return;
    const { mode, entry } = pendingRestore;
    setStatusNotice(null);
    setSubmitting(true);
    try {
      const outcome = await adapter.requestUndo({ historyId: entry.id });
      setPendingRestore(null);
      if (outcome.status === "published") {
        const text =
          mode === "undo"
            ? REGISTRY_EDITOR_COPY.undoSuccess
            : REGISTRY_EDITOR_COPY.restoreSuccess(formatRegistryDate(entry.createdAt));
        setStatusNotice({ tone: "ok", text });
        reload();
      }
    } catch {
      setPendingRestore(null);
      setStatusNotice({ tone: "error", text: REGISTRY_EDITOR_COPY.changeFailure });
    } finally {
      setSubmitting(false);
    }
  };

  const encryptionHost = record?.encryptionNode
    ? displayCanonicalHost(nodeUrlByDid.get(record.encryptionNode) ?? record.encryptionNode)
    : null;

  return (
    <SectionCard id="registry" icon={ServerIcon} title={REGISTRY_EDITOR_COPY.heading}>
      <p className="text-xs text-muted-foreground">{REGISTRY_EDITOR_COPY.intro}</p>

      {activeNode && (
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs"
          data-testid="registry-connected-node"
        >
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <span className="font-medium">Connected node</span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                {transportLabel(activeNode.transport)}
              </span>
            </div>
            <p className="break-all font-mono text-[11px] text-muted-foreground">
              {displayCanonicalHost(activeNode.url)}
            </p>
          </div>
          {activeNode.latencyMs !== undefined && (
            <span className="tabular-nums text-[11px] text-muted-foreground">
              {activeNode.latencyMs} ms
            </span>
          )}
        </div>
      )}

      {localNodeStatus?.installed && (
        <div
          className="mt-3 space-y-2 rounded-md border border-border bg-muted/20 p-3 text-xs"
          data-testid="desktop-local-node"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className={`size-2 rounded-full ${localNodeStatus.running ? "bg-emerald-500" : "bg-muted-foreground"}`}
              />
              <span className="font-medium">Local node</span>
              <span className="text-muted-foreground">
                {localNodeStatus.running ? "Running" : "Stopped"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {!localNodeStatus.running ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={localNodeBusy}
                  onClick={() => void controlLocalNode("start")}
                >
                  Start Node
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={localNodeBusy}
                    onClick={() => void controlLocalNode("stop")}
                  >
                    Stop Node
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={localNodeBusy}
                    onClick={() => void controlLocalNode("restart")}
                  >
                    Restart
                  </Button>
                </>
              )}
            </div>
          </div>
          {localNodeStatus.url && (
            <p className="break-all font-mono text-[11px] text-muted-foreground">
              Local: {localNodeStatus.url}
            </p>
          )}
          {localNodeStatus.lanUrl && (
            <p className="break-all font-mono text-[11px] text-muted-foreground">
              LAN HTTPS: {localNodeStatus.lanUrl}
            </p>
          )}
          {localNodeStatus.remoteUrl && (
            <p className="break-all font-mono text-[11px] text-muted-foreground">
              Remote HTTPS: {localNodeStatus.remoteUrl}
            </p>
          )}
          {localNodeError && (
            <p role="alert" className="text-xs text-destructive">
              {localNodeError}
            </p>
          )}
        </div>
      )}

      {statusNotice && (
        <p
          role={statusNotice.tone === "error" ? "alert" : "status"}
          className={`mt-3 text-xs ${statusNotice.tone === "error" ? "text-destructive" : "text-emerald-700 dark:text-emerald-400"}`}
        >
          {statusNotice.text}
        </p>
      )}

      {recordState.phase === "loading" && (
        <p className="mt-3 text-xs text-muted-foreground">{REGISTRY_EDITOR_COPY.loading}</p>
      )}

      {recordState.phase === "error" && (
        <div className="mt-3 space-y-2" data-testid="registry-error">
          <p role="alert" className="text-xs text-destructive">
            {REGISTRY_EDITOR_COPY.registryUnreachable}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={reload} className="gap-1.5">
            <RefreshCwIcon className="size-3.5" />
            <span>{REGISTRY_EDITOR_COPY.retryButton}</span>
          </Button>
        </div>
      )}

      {recordState.phase === "missing" && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="registry-missing">
          {REGISTRY_EDITOR_COPY.noRecord}
        </p>
      )}

      {record && (
        <div className="mt-3 space-y-3" data-testid="registry-record">
          {/* Spaces -> Hosts table */}
          <div className="overflow-hidden rounded-md border border-border text-xs">
            <div className="grid grid-cols-2 border-b border-border bg-muted/50 px-3 py-1.5 font-medium text-muted-foreground">
              <span>{REGISTRY_EDITOR_COPY.labels.space}</span>
              <span>{REGISTRY_EDITOR_COPY.labels.host}</span>
            </div>
            {record.spaces.map((space) => {
              const label = spaceDisplayName(space.space).name;
              return (
                <div
                  key={space.space}
                  data-testid="registry-space-row"
                  className="grid grid-cols-2 gap-2 border-b border-border px-3 py-2 last:border-b-0"
                >
                  <span className="truncate font-medium" title={space.space}>
                    {label}
                  </span>
                  <div className="space-y-1">
                    {space.nodes.length === 0 ? (
                      <span className="block break-all font-mono">{REGISTRY_EDITOR_COPY.notSet}</span>
                    ) : (
                      space.nodes.map((member) => {
                        const host = displayCanonicalHost(nodeUrlByDid.get(member.did) ?? member.did);
                        return (
                          <div key={`${member.did}:${member.mode}`} className="space-y-0.5">
                            <span className="block break-all font-mono">{host}</span>
                            {member.mode === "read-only" && (
                              <span className="block text-[11px] text-muted-foreground">
                                {REGISTRY_EDITOR_COPY.readOnlyNote}
                              </span>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
            {/* Encryption node on its own distinct row */}
            <div
              data-testid="registry-encryption-row"
              className="grid grid-cols-2 gap-2 border-t border-border bg-amber-500/10 px-3 py-2"
            >
              <span className="font-medium text-amber-800 dark:text-amber-300">
                {REGISTRY_EDITOR_COPY.encryptionLabel}
              </span>
              <span className="break-all font-mono text-amber-900 dark:text-amber-200">
                {encryptionHost ?? REGISTRY_EDITOR_COPY.notSet}
              </span>
            </div>
          </div>

          {/* Hosts & version metadata */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span data-testid="registry-nodes">
              {REGISTRY_EDITOR_COPY.hostsLabel}:{" "}
              {record.nodes.map((node) => displayCanonicalHost(node.url)).join(", ") || REGISTRY_EDITOR_COPY.notSet}
            </span>
            <span data-testid="registry-sequence" className="tabular-nums">
              {REGISTRY_EDITOR_COPY.versionLabel(record.sequence)}
            </span>
          </div>

          {latestMatchesCurrent && latestHistory && (
            <p className="text-[11px] text-muted-foreground" data-testid="registry-last-changed">
              {REGISTRY_EDITOR_COPY.updatedLabel(
                formatRegistryDate(latestHistory.createdAt),
                latestHistory.requestingOrigin,
              )}
            </p>
          )}

          {/* Read-only notice when OpenKey lacks requestRegistryChange and requestRegistryUndo */}
          {!adapter.canEdit && !adapter.canUndo && (
            <p className="text-xs text-muted-foreground" data-testid="registry-read-only-note">
              {REGISTRY_EDITOR_COPY.readOnlyNote}
            </p>
          )}

          {/* Change button & inline editor (only when OpenKey.requestRegistryChange is present) */}
          {adapter.canEdit && !editing && (
            <div>
              <Button type="button" variant="outline" size="sm" onClick={openEditor} disabled={submitting}>
                {REGISTRY_EDITOR_COPY.changeButton}
              </Button>
            </div>
          )}

          {adapter.canEdit && editing && draft && (
            <form
              noValidate
              onSubmit={(e) => void submitChange(e)}
              className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
              data-testid="registry-editor-form"
            >
              {record.spaces.length > 0 ? (
                record.spaces.map((space) => {
                  const inputId = `registry-space-${space.space}`;
                  const label = spaceDisplayName(space.space).name;
                  return (
                    <div key={space.space} className="space-y-1">
                      <label htmlFor={inputId} className="block text-xs font-medium">
                        {label}
                      </label>
                      <input
                        id={inputId}
                        type="url"
                        value={draft.spaceUrls[space.space] ?? ""}
                        onChange={(e) => {
                          const nextValue = e.target.value;
                          setDraft((prev) =>
                            prev
                              ? { ...prev, spaceUrls: { ...prev.spaceUrls, [space.space]: nextValue } }
                              : prev,
                          );
                        }}
                        placeholder="https://node.tinycloud.xyz"
                        className="min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0 fine:text-xs"
                      />
                    </div>
                  );
                })
              ) : (
                draft.nodeUrls.map((url, index) => {
                  const inputId = `registry-node-${index}`;
                  return (
                    <div key={inputId} className="space-y-1">
                      <label htmlFor={inputId} className="block text-xs font-medium">
                        {REGISTRY_EDITOR_COPY.labels.host} {index + 1}
                      </label>
                      <input
                        id={inputId}
                        type="url"
                        value={url}
                        onChange={(e) => {
                          const nextValue = e.target.value;
                          setDraft((prev) => {
                            if (!prev) return prev;
                            const next = [...prev.nodeUrls];
                            next[index] = nextValue;
                            return { ...prev, nodeUrls: next };
                          });
                        }}
                        placeholder="https://node.tinycloud.xyz"
                        className="min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0 fine:text-xs"
                      />
                    </div>
                  );
                })
              )}

              <div className="space-y-1">
                <label
                  htmlFor="registry-encryption-node"
                  className="block text-xs font-medium text-amber-800 dark:text-amber-300"
                >
                  {REGISTRY_EDITOR_COPY.encryptionLabel}
                </label>
                <input
                  id="registry-encryption-node"
                  type="url"
                  value={draft.encryptionUrl}
                  onChange={(e) => {
                    const nextValue = e.target.value;
                    setDraft((prev) => (prev ? { ...prev, encryptionUrl: nextValue } : prev));
                  }}
                  placeholder={REGISTRY_EDITOR_COPY.notSet}
                  className="min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0 fine:text-xs"
                />
              </div>

              {editError && (
                <p role="alert" className="text-xs text-destructive">
                  {editError}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" size="sm" disabled={submitting}>
                  {REGISTRY_EDITOR_COPY.saveButton}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={cancelEditor} disabled={submitting}>
                  {REGISTRY_EDITOR_COPY.cancelButton}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Recent changes + Undo (latest when sequence matches) / Restore (every other row) */}
      {(adapter.canEdit || adapter.canUndo) &&
        (historyState.phase === "error" || (historyState.phase === "loaded" && historyEntries.length > 0)) && (
          <div className="mt-4 border-t border-border pt-3" data-testid="registry-history">
            <h3 className="text-xs font-semibold tracking-tight">{REGISTRY_EDITOR_COPY.historyHeading}</h3>
            {historyState.phase === "error" && (
              <div className="mt-2 space-y-2">
                <p role="alert" className="text-xs text-destructive">
                  {REGISTRY_EDITOR_COPY.historyUnavailable}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={reload} className="gap-1.5">
                  <RefreshCwIcon className="size-3.5" />
                  <span>{REGISTRY_EDITOR_COPY.retryButton}</span>
                </Button>
              </div>
            )}
            {historyState.phase === "loaded" && historyEntries.length > 0 && (
              <ul className="mt-2 space-y-2">
                {historyEntries.map((entry, index) => {
                  const nextRecord =
                    index === 0
                      ? latestMatchesCurrent
                        ? record
                        : null
                      : (historyEntries[index - 1]?.previousRecord ?? null);
                  const changes = countRecordChanges(entry.previousRecord, nextRecord);
                  const formattedDate = formatRegistryDate(entry.createdAt);
                  const showUndo = adapter.canUndo && record !== null && index === 0 && latestMatchesCurrent;
                  const showRestore = adapter.canUndo && record !== null && !showUndo;
                  return (
                    <li
                      key={entry.id}
                      data-testid="registry-history-row"
                      className="flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <span className="min-w-0 break-words text-muted-foreground">
                        {REGISTRY_EDITOR_COPY.historyRow(formattedDate, entry.requestingOrigin, changes)}
                      </span>
                      {showUndo && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={submitting}
                          onClick={() => setPendingRestore({ mode: "undo", entry })}
                          className="shrink-0 gap-1"
                        >
                          <Undo2Icon className="size-3.5" />
                          <span>{REGISTRY_EDITOR_COPY.undoButton}</span>
                        </Button>
                      )}
                      {showRestore && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={submitting}
                          onClick={() => setPendingRestore({ mode: "restore", entry })}
                          className="shrink-0 gap-1"
                        >
                          <RotateCcwIcon className="size-3.5" />
                          <span>{REGISTRY_EDITOR_COPY.restoreButton}</span>
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

      {adapter.canUndo && pendingRestore && (
        <AlertDialog open onOpenChange={(open) => { if (!open) setPendingRestore(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {pendingRestore.mode === "undo"
                  ? REGISTRY_EDITOR_COPY.undoConfirmTitle
                  : REGISTRY_EDITOR_COPY.restoreConfirmTitle(formatRegistryDate(pendingRestore.entry.createdAt))}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {pendingRestore.mode === "undo"
                  ? REGISTRY_EDITOR_COPY.undoConfirmBody(formatRegistryDate(pendingRestore.entry.createdAt))
                  : REGISTRY_EDITOR_COPY.restoreConfirmBody}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={submitting} onClick={() => setPendingRestore(null)}>
                {pendingRestore.mode === "undo"
                  ? REGISTRY_EDITOR_COPY.undoConfirmCancel
                  : REGISTRY_EDITOR_COPY.restoreConfirmCancel}
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={submitting}
                onClick={(event) => {
                  event.preventDefault();
                  void confirmRestore();
                }}
              >
                {pendingRestore.mode === "undo"
                  ? REGISTRY_EDITOR_COPY.undoConfirmApprove
                  : REGISTRY_EDITOR_COPY.restoreConfirmApprove}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </SectionCard>
  );
}
