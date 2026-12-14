// Production Apple Health UI component tests (SSR + non-iOS suppression + read-only grants + delete confirm).

import { afterEach, describe, expect, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { renderToStaticMarkup } from "react-dom/server";

import { HEALTH_RECORD_SCHEMA } from "@/lib/health/healthStore";
import { AppleHealthSection, AppleHealthView, type AppleHealthViewProps } from "./AppleHealthSection";

const savedCapacitor = {
  isNativePlatform: Capacitor.isNativePlatform,
  getPlatform: Capacitor.getPlatform,
  isPluginAvailable: Capacitor.isPluginAvailable,
};

afterEach(() => {
  Capacitor.isNativePlatform = savedCapacitor.isNativePlatform;
  Capacitor.getPlatform = savedCapacitor.getPlatform;
  Capacitor.isPluginAvailable = savedCapacitor.isPluginAvailable;
});

const noop = () => {};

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

  test("disconnected state renders Connect Apple Health and Privacy policy link without spike copy", () => {
    const html = renderToStaticMarkup(<AppleHealthView {...baseProps()} />);
    expect(html).toContain("Connect Apple Health");
    expect(html).toContain("Privacy policy");
    expect(html).toContain(":health");
    expect(html).toContain("health/v1");
    expect(html).not.toContain("exo-health");
    expect(html).not.toContain("development preview");
  });

  test("connected state renders 5-metric table, honest iOS read-state note, agent grant controls, and two-step delete", () => {
    const html = renderToStaticMarkup(
      <AppleHealthView
        {...baseProps({
          enabled: true,
          hasStoragePermission: true,
          lastSyncedAt: Date.parse("2026-12-14T10:00:00.000Z"),
          confirmDeleteOpen: true,
          records: [
            {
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
            },
          ],
          grants: [
            {
              cid: "bafyhealthgrant1",
              delegateDid: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
              label: "Feed Curator",
              spaceId: "tinycloud:pkh:eip155:1:0x1234:health",
              keyPath: "health/v1",
              createdAt: "2026-12-14T10:00:00.000Z",
              expiresAt: "2027-01-12T10:00:00.000Z",
            },
          ],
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
    expect(html).toContain("9,120");
    expect(html).toContain("7 h 35 min");
    expect(html).toContain("Core 4 h 10 min");
    expect(html).toContain("64 (48–129) bpm");
    expect(html).toContain("52 bpm");
    expect(html).toContain("71 ms");
    expect(html).toContain("iOS keeps read choices private");
    expect(html).toContain("Feed Curator");
    expect(html).toContain("Copy permission slip");
    expect(html).not.toContain("must-never-render-inline");
    expect(html).toContain("Revoke");
    expect(html).toContain("Confirm delete");
  });
});
