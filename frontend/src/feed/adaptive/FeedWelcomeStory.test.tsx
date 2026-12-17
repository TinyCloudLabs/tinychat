import { afterEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { CONNECTORS } from "@/lib/connectors/registry";
import { connectorFeedSummary } from "../connectorFeedStatus";
import {
  FeedWelcomeStory,
  readWelcomeStorySeen,
  saveWelcomeStorySeen,
} from "./FeedWelcomeStory";

let restoreDom: (() => void) | undefined;
const roots: Array<{ root: Root; host: HTMLElement }> = [];

async function mount(element: JSX.Element): Promise<HTMLElement> {
  restoreDom ??= installDom();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push({ root, host });
  await act(async () => {
    root.render(<MemoryRouter>{element}</MemoryRouter>);
  });
  return host;
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, host } = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    host.remove();
  }
  restoreDom?.();
  restoreDom = undefined;
});

describe("FeedWelcomeStory", () => {
  test("walks through Seed Your Vault (with real file/connector status + note) to Starter Routines and hands off to TrustBot", async () => {
    const onDismiss = mock(() => {});
    const onAskPrivateAgent = mock(() => {});
    const onSaveRoutines = mock(async () => {});
    const onAskWithSeed = mock(() => {});

    const host = await mount(
      <FeedWelcomeStory
        cardCount={0}
        connectorSummaries={[
          {
            id: "granola",
            name: "Granola",
            connected: true,
            itemCount: 12,
            syncing: false,
            lastSyncedAt: "2026-12-10T10:00:00Z",
          },
        ]}
        onDismiss={onDismiss}
        onAskPrivateAgent={onAskPrivateAgent}
        onSaveRoutines={onSaveRoutines}
        onAskWithSeed={onAskWithSeed}
      />,
    );

    // Step 1: Seed your vault shows real connector count + Cloud Companion + recording link
    expect(host.textContent).toContain("Let’s give your vault something to work with.");
    expect(host.textContent).toContain("12 imported");
    expect(host.querySelector('a[href="/chat/connectors"]')).not.toBeNull();
    expect(host.querySelector('a[href="/chat/capture"]')).not.toBeNull();

    // Attach a real local text file via the hidden file input
    const fileInput = host.querySelector<HTMLInputElement>("[data-welcome-file-input]")!;
    const file = new File(["Runway extends to 16.1 months at $39/seat."], "q3-notes.md", {
      type: "text/markdown",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.textContent).toContain("q3-notes.md");

    // Advance to Step 2: Starter routines
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-next]")!.click();
    });
    expect(host.querySelector("[data-welcome-panel='routines']")).not.toBeNull();
    expect(host.textContent).toContain("q3-notes.md");

    // Finish triggers real policy save, marks welcome dismissed, and sends seeded file prompt to TrustBot
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-done]")!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onSaveRoutines).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAskWithSeed).toHaveBeenCalledTimes(1);
  });

  test("only offers available sources and separates connection, import progress and usable context", async () => {
    const open = mock(() => {});
    const empty = { connected: true, syncing: false, itemCount: 0, lastSyncedAt: null };
    const host = await mount(
      <FeedWelcomeStory cardCount={0} onDismiss={() => {}} onAskPrivateAgent={() => {}}
        onOpenConnectors={open}
        connectorSummaries={[
          { ...empty, id: "google-meet", name: "Google Meet" },
          { ...empty, id: "fireflies", name: "Fireflies", syncIncomplete: true },
        ]}
      />,
    );
    expect(host.textContent).not.toContain("Granola");
    expect(host.textContent).not.toContain("Calendar");
    expect(host.textContent).toContain("No imports yet");
    expect(host.textContent).toContain("Check sync");
    expect(host.textContent).not.toContain("Continue with 2 sources");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-welcome-connect-tool="fireflies"]')!.click());
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-next]")!.click());
    expect(host.textContent).toContain("Ready whenever you add a source");
  });

  test("a completed queue check never advertises locked or leftover imports as active", async () => {
    const descriptor = CONNECTORS.find(c => c.id === "fireflies")!;
    const connection = { connectorId: descriptor.id, status: "connected", itemCount: 2,
      lastSyncedAt: null, lastSyncStatus: "ok", lastSyncError: null } as const;
    const pending = { source: descriptor.source, phase: "enabled", pendingCount: 3,
      ingestBlocked: null, surfaceBlocked: false, lastIngest: null } as const;
    for (const ingestBlocked of ["secrets-locked", "key-missing", null] as const) {
      const summary = connectorFeedSummary(descriptor, connection, {
        featureDark: false, connectors: [{ ...pending, ingestBlocked }],
      });
      const host = await mount(<FeedWelcomeStory cardCount={0} connectorSummaries={[summary]}
        onDismiss={() => {}} onAskPrivateAgent={() => {}} />);
      expect(host.textContent).toContain("Check sync");
      expect(host.textContent).not.toContain("Syncing");
    }
    // Ignore a stale queue when background notifications are disabled.
    const stale = connectorFeedSummary(descriptor, connection, { featureDark: true, connectors: [pending] });
    const host = await mount(<FeedWelcomeStory cardCount={0} connectorSummaries={[stale]}
      onDismiss={() => {}} onAskPrivateAgent={() => {}} />);
    expect(host.textContent).toContain("2 imported");
  });

  test("Skip to Feed dismisses cleanly without saving routines", async () => {
    const onDismiss = mock(() => {});
    const onSaveRoutines = mock(async () => {});
    const host = await mount(
      <FeedWelcomeStory
        cardCount={0}
        onDismiss={onDismiss}
        onAskPrivateAgent={() => {}}
        onSaveRoutines={onSaveRoutines}
      />,
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-skip]")!.click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSaveRoutines).not.toHaveBeenCalled();
  });

  test("persists welcome seen state per account key", () => {
    restoreDom ??= installDom();
    expect(readWelcomeStorySeen("acct:space-1")).toBe(false);
    saveWelcomeStorySeen(true, "acct:space-1");
    expect(readWelcomeStorySeen("acct:space-1")).toBe(true);
    expect(readWelcomeStorySeen("acct:space-2")).toBe(false);
    saveWelcomeStorySeen(false, "acct:space-1");
    expect(readWelcomeStorySeen("acct:space-1")).toBe(false);
  });

  test("uploads files through TinyCloud handler, renders persisted badge, and supports removal", async () => {
    const onUploadVaultFile = mock(async (file: File) => ({
      version: 1 as const,
      id: "vf_saved_1",
      name: file.name,
      mimeType: "text/markdown",
      sizeBytes: file.size,
      uploadedAt: "2026-12-11T17:30:00Z",
      extractionStatus: "extracted" as const,
      extractedChars: 42,
      truncated: false,
      excerpt: "Runway extends to 16.1 months",
      extractedText: "Runway extends to 16.1 months at $39/seat.",
    }));
    const onDeleteVaultFile = mock(async () => {});

    const host = await mount(
      <FeedWelcomeStory
        cardCount={0}
        onUploadVaultFile={onUploadVaultFile}
        onDeleteVaultFile={onDeleteVaultFile}
        onDismiss={() => {}}
        onAskPrivateAgent={() => {}}
      />,
    );

    const fileInput = host.querySelector<HTMLInputElement>("[data-welcome-file-input]")!;
    const file = new File(["Runway extends to 16.1 months at $39/seat."], "board-plan.md", {
      type: "text/markdown",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(onUploadVaultFile).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-vault-saved-badge]")?.textContent).toContain("Saved in TinyCloud");
    expect(host.querySelector("[data-vault-saved-badge]")?.textContent).toContain("Readable");

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-remove-file]")!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onDeleteVaultFile).toHaveBeenCalledWith("vf_saved_1");
    expect(host.querySelector("[data-welcome-attached-file]")).toBeNull();
  });

  test("compact setup keeps a draft when collapsed and stays closed across Feed refreshes", async () => {
    const onDismiss = mock(() => {});
    const onSaveRoutines = mock(async () => {});
    const guide = (cardCount: number) => (
      <FeedWelcomeStory
        cardCount={cardCount}
        startCompact={cardCount > 0}
        onDismiss={onDismiss}
        onAskPrivateAgent={() => {}}
        onSaveRoutines={onSaveRoutines}
      />
    );
    const host = await mount(guide(7));
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-controls][aria-expanded]")!;
    const panel = host.querySelector<HTMLElement>("[data-feed-welcome-story]")!;
    expect(toggle.getAttribute("aria-controls")).toBe(panel.id);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
    await act(async () => toggle.click());
    expect(panel.hidden).toBe(false);
    const input = host.querySelector<HTMLInputElement>("[data-welcome-note-input]")!;
    const suggestion = input.nextElementSibling!.querySelector<HTMLButtonElement>("button")!;
    const draft = suggestion.textContent!.trim();
    expect(draft.length).toBeGreaterThan(0);
    await act(async () => suggestion.click());
    expect(input.value).toBe(draft);
    await act(async () => toggle.click());
    await act(async () => roots[0]!.root.render(<MemoryRouter>{guide(0)}</MemoryRouter>));
    expect(panel.hidden).toBe(true);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector<HTMLInputElement>("[data-welcome-note-input]")!.value).toBe(draft);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onSaveRoutines).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-dismiss]")!.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
