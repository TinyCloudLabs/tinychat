// Production Apple Health UI component tests (SSR + non-iOS suppression + read-only grants + delete confirm).

import { afterEach, describe, expect, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { renderToStaticMarkup } from "react-dom/server";

import { clearHealthSyncRuntimeState, isHealthSyncEnabled } from "@/lib/health/healthForegroundSync";
import { HEALTH_RECORD_SCHEMA, type HealthDailyRecord } from "@/lib/health/healthStore";
import {
  AppleHealthSection,
  AppleHealthView,
  connectAppleHealth,
  formatHealthSyncNotice,
  type AppleHealthViewProps,
} from "./AppleHealthSection";

const savedCapacitor = {
  isNativePlatform: Capacitor.isNativePlatform,
  getPlatform: Capacitor.getPlatform,
  isPluginAvailable: Capacitor.isPluginAvailable,
};
const prevWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  Capacitor.isNativePlatform = savedCapacitor.isNativePlatform;
  Capacitor.getPlatform = savedCapacitor.getPlatform;
  Capacitor.isPluginAvailable = savedCapacitor.isPluginAvailable;
  clearHealthSyncRuntimeState();
  if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = prevWindow;
});

const noop = () => {};

const SAMPLE_RECORD: HealthDailyRecord = {
  schema: HEALTH_RECORD_SCHEMA,
  date: "2026-12-14",
  timeZone: "Europe/Paris",
  platform: "ios",
  source: "healthkit",
  steps: 9120,
  sleepMinutes: 455,
  sleepBlocks: 1,
  coreSleepMinutes: 250,
  deepSleepMinutes: 95,
  remSleepMinutes: 110,
  heartRate: { min: 48, avg: 64, max: 129 },
  restingHeartRateBpm: 52,
  hrvMs: 71,
  dataSources: ["com.apple.health.watch"],
  readStateKnowable: false,
  readAt: "2026-12-14T10:00:00.000Z",
};

const SAMPLE_GRANT = {
  cid: "bafyhealthgrant1",
  delegateDid: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
  label: "Feed Curator",
  spaceId: "tinycloud:pkh:eip155:1:0x1234:health",
  keyPath: "health/v1" as const,
  createdAt: "2026-12-14T10:00:00.000Z",
  expiresAt: "2027-01-12T10:00:00.000Z",
};

function baseProps(overrides: Partial<AppleHealthViewProps> = {}): AppleHealthViewProps {
  return {
    availability: {
      platform: "ios",
      status: "available",
      reason: null,
      permissionsDeclared: true,
      backgroundRead: "unavailable",
      historyRead: "available",
    },
    enabled: false,
    hasStoragePermission: false,
    syncing: false,
    busyAction: null,
    confirmDeleteOpen: false,
    lastSyncedAt: null,
    records: [],
    agents: [{ agentId: "curator", agentDid: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", label: "Feed Curator" }],
    selectedDelegateDid: "",
    grantLabel: "",
    grantDays: 29,
    showCustomAgentInput: false,
    grants: [],
    lastMintedSlip: null,
    slipCopied: false,
    error: null,
    notice: null,
    onConnect: noop,
    onSyncNow: noop,
    onOpenAppleHealth: noop,
    onDisconnect: noop,
    onRequestDelete: noop,
    onConfirmDelete: noop,
    onCancelDelete: noop,
    onChangeDelegateDid: noop,
    onChangeGrantLabel: noop,
    onChangeGrantDays: noop,
    onSelectAgent: noop,
    onToggleCustomAgentInput: noop,
    onGrantAccess: noop,
    onRevokeGrant: noop,
    onCopyPermissionSlip: noop,
    ...overrides,
  };
}

describe("AppleHealthSection", () => {
  test("renders nothing outside native iOS", () => {
    Capacitor.isNativePlatform = () => false;
    Capacitor.getPlatform = () => "web";
    Capacitor.isPluginAvailable = () => true;
    expect(renderToStaticMarkup(<AppleHealthSection tcw={{} as TinyCloudWeb} />)).toBe("");

    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "android";
    Capacitor.isPluginAvailable = () => true;
    expect(renderToStaticMarkup(<AppleHealthSection tcw={{} as TinyCloudWeb} />)).toBe("");
  });
});

describe("AppleHealthView", () => {
  test("unavailable device hides connect and sync controls", () => {
    const html = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          availability: {
            platform: "ios",
            status: "unavailable",
            reason: "device_unsupported",
            permissionsDeclared: true,
            backgroundRead: "unavailable",
            historyRead: "available",
          },
        })}
      />,
    );
    expect(html).toContain("Apple Health is not available on this iOS device.");
    expect(html).not.toContain("apple-health-connect");
    expect(html).not.toContain("apple-health-sync");
  });

  test("disconnected state renders plain-English copy without :health or health/v1 jargon", () => {
    const html = renderToStaticMarkup(<AppleHealthView {...baseProps()} />);
    expect(html).toContain("Connect Apple Health");
    expect(html).toContain("Privacy policy");
    expect(html).toContain("private health space");
    expect(html).not.toContain(":health");
    expect(html).not.toContain("health/v1");
    expect(html).not.toContain("exo-health");
    expect(html).not.toContain("development preview");
  });

  test("connected empty state explains hidden iOS read permissions and Apple Health path", () => {
    const html = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: true,
          hasStoragePermission: true,
          records: [],
        })}
      />,
    );

    expect(html).toContain("No health summaries found for the last 7 days.");
    expect(html).toContain("iOS keeps read choices private");
    expect(html).toContain("Apple Health → Sharing → Apps → TinyCloud One");
    expect(html).toContain("Sharing → Apps → TinyCloud One");
  });

  test("connected state renders 5-metric table with uniform em-dash placeholders, 1-tap agent picks primary, and delete grants note", () => {
    const html = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: true,
          hasStoragePermission: true,
          lastSyncedAt: Date.parse("2026-12-14T10:00:00.000Z"),
          confirmDeleteOpen: true,
          records: [
            SAMPLE_RECORD,
            {
              schema: HEALTH_RECORD_SCHEMA,
              date: "2026-12-13",
              timeZone: "Europe/Paris",
              platform: "ios",
              source: "healthkit",
              steps: undefined,
              sleepMinutes: null,
              heartRate: undefined,
              restingHeartRateBpm: null,
              hrvMs: undefined,
              dataSources: [],
              readStateKnowable: false,
              readAt: "2026-12-14T10:00:00.000Z",
            },
          ],
          grants: [SAMPLE_GRANT],
          lastMintedSlip: {
            cid: "bafyhealthgrant1",
            label: "Feed Curator",
            serializedDelegation: "{\"secretOrRaw\":\"must-never-render-inline\"}",
          },
        })}
      />,
    );

    expect(html).toContain("Connected");
    expect(html).toContain("Sync now");
    expect(html).toContain("Open Apple Health");
    expect(html).toContain("Sharing → Apps → TinyCloud One");
    expect(html).toContain("9,120");
    expect(html).toContain("7 h 35 min");
    expect(html).toContain("Core 4 h 10 min");
    expect(html).toContain("64 (48–129) bpm");
    expect(html).toContain("52 bpm");
    expect(html).toContain("71 ms");
    expect(html).not.toContain(">–<");
    expect(html).toContain(">—<");
    expect(html).toContain("iOS keeps read choices private");
    expect(html).toContain("Feed Curator");
    expect(html).toContain("Another agent (enter ID)");
    expect(html).not.toContain("apple-health-delegate-did");
    expect(html).toContain("Paste this permission slip into your agent so it can read your health summaries.");
    expect(html).toContain("Copy permission slip");
    expect(html).not.toContain("must-never-render-inline");
    expect(html).toContain("https://account.tinycloud.xyz/delegations");
    expect(html).toContain("Active agent read grants stay listed below until you revoke them or they expire.");
    expect(html).toContain("Revoke");
    expect(html).toContain("Confirm delete");
    expect(html).not.toContain(":health");
    expect(html).not.toContain("health/v1");
  });

  test("custom agent toggle or zero Feed agents reveals verifiable ID input and 1-line hint", () => {
    const toggledHtml = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: true,
          hasStoragePermission: true,
          showCustomAgentInput: true,
        })}
      />,
    );
    expect(toggledHtml).toContain("Hide custom agent ID");
    expect(toggledHtml).toContain("apple-health-delegate-did");
    expect(toggledHtml).toContain("Copy the agent&#x27;s verifiable ID from its settings or profile");

    const noAgentsHtml = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: true,
          hasStoragePermission: true,
          agents: [],
        })}
      />,
    );
    expect(noAgentsHtml).toContain("apple-health-delegate-did");
    expect(noAgentsHtml).not.toContain("apple-health-custom-agent-toggle");
  });

  test("grant form is gated to connected/permitted state while active grants list remains revocable when disconnected", () => {
    const disconnectedWithRecordsOnly = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: false,
          hasStoragePermission: false,
          records: [SAMPLE_RECORD],
          grants: [],
        })}
      />,
    );
    expect(disconnectedWithRecordsOnly).not.toContain("apple-health-grants");
    expect(disconnectedWithRecordsOnly).not.toContain("apple-health-grant-submit");

    const disconnectedWithActiveGrant = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: false,
          hasStoragePermission: false,
          records: [SAMPLE_RECORD],
          grants: [SAMPLE_GRANT],
          confirmDeleteOpen: true,
        })}
      />,
    );
    expect(disconnectedWithActiveGrant).toContain("apple-health-grants");
    expect(disconnectedWithActiveGrant).toContain("apple-health-grant-list");
    expect(disconnectedWithActiveGrant).toContain("Revoke");
    expect(disconnectedWithActiveGrant).toContain("https://account.tinycloud.xyz/delegations");
    expect(disconnectedWithActiveGrant).not.toContain("apple-health-grant-submit");
    expect(disconnectedWithActiveGrant).not.toContain("apple-health-delegate-did");

    const deleteWithoutGrants = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: true,
          hasStoragePermission: true,
          confirmDeleteOpen: true,
          grants: [],
        })}
      />,
    );
    expect(deleteWithoutGrants).not.toContain("Active agent read grants stay listed below");
  });
});

describe("formatHealthSyncNotice and connectAppleHealth (SF-3)", () => {
  test("zero-count syncs report empty 7-day notice without jargon", () => {
    expect(formatHealthSyncNotice("connect", 0)).toBe("No health summaries found for the last 7 days.");
    expect(formatHealthSyncNotice("sync", 0)).toBe("No health summaries found for the last 7 days.");
    expect(formatHealthSyncNotice("connect", 1)).toBe("Synced 1 daily summary.");
    expect(formatHealthSyncNotice("connect", 3)).toBe("Synced 3 daily summaries.");
    expect(formatHealthSyncNotice("sync", 2)).toBe("Updated 2 daily summaries.");
  });

  test("connectAppleHealth keeps sync disabled on skipped or error, and enables only on synced", async () => {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
    };
    const owner = "0x1234567890abcdef1234567890abcdef12345678";
    const tcw = {
      session: () => ({ address: owner, chainId: 1 }),
    } as unknown as Parameters<typeof connectAppleHealth>[0];

    const skippedOutcome = await connectAppleHealth(tcw, async () => ({
      status: "skipped",
      reason: "unavailable",
    }));
    expect(skippedOutcome.status).toBe("skipped");
    expect(isHealthSyncEnabled(owner)).toBe(false);

    const errorOutcome = await connectAppleHealth(tcw, async () => ({
      status: "error",
      error: "boom",
    }));
    expect(errorOutcome.status).toBe("error");
    expect(isHealthSyncEnabled(owner)).toBe(false);

    const syncedOutcome = await connectAppleHealth(tcw, async () => ({
      status: "synced",
      outcome: { saved: ["2026-12-14"], skipped: 0, spaceId: "tinycloud:pkh:eip155:1:0x1234:health" },
      skippedDays: 0,
    }));
    expect(syncedOutcome.status).toBe("synced");
    expect(isHealthSyncEnabled(owner)).toBe(true);
  });
});
