// The Meet row's engine-derived state follows the account that is mounted: a checkpoint, a count or a
// log written for one account is never shown for another (TC-1376).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import * as connectorStore from "@/lib/connectors/connectorStore";
import { publishGmeetMeetingCount, resetGmeetMeetingCountsForTests } from "@/lib/connectors/gmeetLiveCount";
import { __setInjectedBuildInfoForTests } from "@/lib/buildInfo";
import {
  _resetGmeetSyncSingleFlightForTests,
  syncGoogleMeet,
  type GmeetSyncClient,
  type GmeetSyncStore,
} from "@/lib/connectors/gmeetSync";
import { installDom } from "@/test/dom";
import { makeFakeTinyCloud } from "../../../test/connectors/fake-tinycloud";
import { useGmeetRowStatus, type GmeetRowStatus } from "./useGmeetRowStatus";

let uninstall: () => void;
beforeEach(() => {
  uninstall = installDom();
  connectorStore._resetConnectorSchemaMemoForTests();
  _resetGmeetSyncSingleFlightForTests();
  resetGmeetMeetingCountsForTests();
});
afterEach(() => {
  __setInjectedBuildInfoForTests(null);
  uninstall();
});

describe("useGmeetRowStatus", () => {
  test("an interrupted Notes sync and the live count are read for the mounted account only", async () => {
    const alice = makeFakeTinyCloud({ did: "did:example:alice" });
    const bob = makeFakeTinyCloud({ did: "did:example:bob" });
    const doneIds = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8", "n9", "n10"];
    const written = await connectorStore.putDriveProgress(alice.tcw, "google-meet", {
      startToken: "t", doneIds, savedAt: new Date().toISOString(), total: 26,
    });
    expect(written.ok).toBe(true);

    let status!: GmeetRowStatus;
    function Probe({ tcw }: { tcw: TinyCloudWeb }) {
      status = useGmeetRowStatus(tcw, { connected: true });
      return null;
    }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const render = (tcw: TinyCloudWeb) => act(async () => { root.render(createElement(Probe, { tcw })); });
    const settle = () => act(async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); });

    await render(alice.tcw);
    await settle();
    expect(status.interrupted).toBe("A Notes sync was interrupted at 11/26. Sync now resumes it.");

    publishGmeetMeetingCount(alice.tcw, 11);
    await settle();
    expect(status.count).toBe(11);

    // Switching account: nothing of Alice's is shown for Bob, not even for the render before Bob's read lands.
    await render(bob.tcw as unknown as TinyCloudWeb);
    expect(status.interrupted).toBeNull();
    expect(status.count).not.toBe(11);
    await settle();
    expect(status.interrupted).toBeNull();
    expect(status.count).toBe(0); // Bob's own rows.

    await render(alice.tcw);
    await settle();
    expect(status.interrupted).toBe("A Notes sync was interrupted at 11/26. Sync now resumes it.");
    await act(async () => { root.unmount(); });
  });

  test("getLog preserves full diagnostic build provenance", async () => {
    __setInjectedBuildInfoForTests({
      version: "0.30.0-beta.27",
      commit: "89936d5abcdef",
      channel: "beta",
    });
    const ok = <T,>(data: T): connectorStore.StoreResult<T> => ({ ok: true, data });
    const client: GmeetSyncClient = {
      delayMs: 0,
      pace: async () => {},
      listConferenceRecords: async () => ({ ok: true, data: [] }),
      listParticipants: async () => ({ ok: true, data: [] }),
      listTranscripts: async () => ({ ok: true, data: [] }),
      listTranscriptEntries: async () => ({ ok: true, data: [] }),
    };
    const store: GmeetSyncStore = {
      isMeetingDeleted: async () => ok(false),
      deleteSourceMeeting: async () => ok(undefined),
      getConnection: async () => ok(null),
      putTranscriptBody: async () => ok(undefined),
      upsertMeeting: async () => ok({ id: "x", inserted: true, createdAt: "t" }),
      updateSyncState: async () => ok(undefined),
      countMeetings: async () => ok(0),
    };
    const alice = makeFakeTinyCloud({ did: "did:example:alice-build" });
    await syncGoogleMeet({ client, store, tcw: alice.tcw });

    let status!: GmeetRowStatus;
    function Probe({ tcw }: { tcw: TinyCloudWeb }) {
      status = useGmeetRowStatus(tcw, { connected: true });
      return null;
    }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { root.render(createElement(Probe, { tcw: alice.tcw })); });
    await act(async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); });

    expect(status.hasLog).toBe(true);
    expect(status.getLog()?.build).toBe("TinyCloud One 0.30.0-beta.27 · web · beta · 89936d5");
    await act(async () => { root.unmount(); });
  });
});
