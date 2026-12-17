import type { BackgroundDrainRecord } from "@/chat/useBackgroundDrain";
import type { ConnectorConnection, ConnectorDescriptor } from "@/lib/connectors/types";

export interface ConnectorFeedSummary {
  id: string;
  name: string;
  connected: boolean;
  statusUnknown?: boolean;
  syncIncomplete?: boolean;
  syncing?: boolean;
  itemCount: number;
  lastSyncedAt: string | null;
}

export function connectorFeedSummary(
  source: ConnectorDescriptor,
  connection: ConnectorConnection | null | undefined,
  drain: BackgroundDrainRecord | null,
): ConnectorFeedSummary {
  // The drain publishes snapshots after a run. Pending work may be blocked or left over after a failure.
  const queue = !drain?.featureDark && drain?.connectors.find(entry => entry.source === source.source);
  const stalled = queue && queue.phase === "enabled" &&
    (queue.surfaceBlocked || !!queue.ingestBlocked || (queue.pendingCount ?? 0) > 0);
  return {
    id: source.id,
    name: source.name,
    connected: connection?.status === "connected",
    statusUnknown: connection === undefined,
    syncIncomplete: !!stalled || connection?.lastSyncStatus === "error" || connection?.lastSyncStatus === "partial",
    itemCount: connection?.itemCount ?? 0,
    lastSyncedAt: connection?.lastSyncedAt ?? null,
  };
}

export function connectorStatusLabel(summary?: ConnectorFeedSummary): string {
  if (!summary || summary.statusUnknown) return "Check status";
  if (!summary.connected) return "Connect";
  if (summary.syncIncomplete) return "Check sync";
  if (summary.syncing) return "Syncing…";
  return summary.itemCount > 0 ? `${summary.itemCount} imported` : "No imports yet";
}
