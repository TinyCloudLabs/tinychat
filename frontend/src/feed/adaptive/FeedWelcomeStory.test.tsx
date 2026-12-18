import { afterEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { CONNECTORS } from "@/lib/connectors/registry";
import { connectorFeedSummary } from "../connectorFeedStatus";
import { createDefaultFeedPolicy, MAX_WINDOW_RULES, parseFeedPolicy } from "./parse";
import { evaluateAdaptiveFeed } from "./engine";
import {
  FeedWelcomeStory,
  readWelcomeStorySeen,
  saveWelcomeStorySeen,
  withFeedPriorities,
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
  test("losing private Chat while saving keeps the note and leaves the guide open", async () => {
    const dismiss = mock(() => {});
    const host = await mount(<FeedWelcomeStory onDismiss={dismiss} onAskWithSeed={() => false} />);
    const note = host.querySelector<HTMLInputElement>("[data-welcome-note-input]")!;
    await act(async () => note.nextElementSibling!.querySelector<HTMLButtonElement>("button")!.click());
    const text = note.value;
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-next]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-ask]")!.click());
    expect(dismiss).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Nothing was sent");
    await act(async () => roots[0]!.root.render(<MemoryRouter><FeedWelcomeStory onDismiss={dismiss} /></MemoryRouter>));
    expect(host.querySelector("[data-welcome-ask]")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-welcome-step="seed"]')!.click());
    expect(host.querySelector<HTMLInputElement>("[data-welcome-note-input]")?.value).toBe(text);
  });

  test("only the explicit Chat action sends selected notes and file content to TrustBot", async () => {
    const onDismiss = mock(() => {});
    const onSaveRoutines = mock(async (_input: unknown) => {});
    const onAskWithSeed = mock((_prompt: string) => {});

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
        onSaveRoutines={onSaveRoutines}
        onAskWithSeed={onAskWithSeed}
      />,
    );

    expect(host.textContent).toContain("Add a source or go straight to Feed preferences.");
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

    const input = host.querySelector<HTMLInputElement>("[data-welcome-note-input]")!;
    await act(async () => input.nextElementSibling!.querySelector<HTMLButtonElement>("button")!.click());
    const note = input.value;
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-next]")!.click();
    });
    expect(host.querySelector("[data-welcome-panel='routines']")).not.toBeNull();
    expect(host.textContent).toContain("q3-notes.md");
    expect(host.textContent).toContain("Connected Feed agents can see your priority choices");
    expect(host.textContent).toContain("your note and an excerpt from q3-notes.md to private Chat");

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-ask]")!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onSaveRoutines.mock.calls).toEqual([[["decisions", "follow-ups"]]]);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAskWithSeed).toHaveBeenCalledTimes(1);
    expect(onAskWithSeed.mock.calls[0]![0]).toContain("Runway extends to 16.1 months");
    expect(onAskWithSeed.mock.calls[0]![0]).toContain(note);
  });

  test("a saved file is opt-in and saving preferences alone sends nothing to Chat", async () => {
    const onAsk = mock(() => {});
    const onSave = mock(async (_input: unknown) => {});
    const host = await mount(<FeedWelcomeStory onDismiss={() => {}}
      onAskWithSeed={onAsk} onSaveRoutines={onSave} uploadedFiles={[{
        id: "vault123", name: "private.txt", mimeType: "text/plain", sizeBytes: 30,
        uploadedAt: "2026-12-11T17:30:00Z", extractionStatus: "extracted", extractedChars: 30,
        truncated: false, excerpt: "private excerpt",
      }]} />);
    expect(host.querySelector("[data-welcome-attached-file]")).toBeNull();
    const picker = host.querySelector<HTMLSelectElement>("select")!;
    expect(picker.value).toBe("");
    await act(async () => {
      picker.value = "vault123";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-next]")!.click());
    expect(host.textContent).toContain("an excerpt from private.txt");
    expect(host.textContent).not.toContain("Turn on");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-done]")!.click());
    expect(onAsk).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onSave.mock.calls)).not.toContain("private");
  });

  test("selected priorities boost matching cards without adding recipes or disturbing existing rules and quiet hours", () => {
    const existing = createDefaultFeedPolicy();
    existing.windows.find(window => window.id === "evening")!.mode = "quiet";
    existing.windowRules.workday.push({ id: "prior", label: "Prior rule", match: { topics: ["ops"] }, boost: 12 });
    const next = parseFeedPolicy(withFeedPriorities(existing, ["prep", "recaps", "decisions", "follow-ups"]))!;
    expect(next.recipes).toEqual([]);
    expect(next.windowRules.evening).toEqual([]);
    expect(next.windowRules.workday).toContainEqual(existing.windowRules.workday[0]!);
    expect(existing.windowRules.workday).toHaveLength(1);
    const cards = ["update", "meeting-prep", "meeting-recap", "ask", "task"].map(key => ({
      key, item: key, sourceId: "test", kind: key, createdAt: "2026-12-11T10:00:00Z",
      urgency: 1, needsResponse: false, display: { topic: key },
    }));
    const ranked = evaluateAdaptiveFeed(cards, next, Date.parse("2026-12-11T11:00:00Z"), { windowOverride: "workday" });
    expect(ranked.active.at(-1)?.key).toBe("update");
    expect(ranked.active).toHaveLength(5);
  });

  test("clearing priorities sticks on reopen and an unchanged visit does not write", async () => {
    const save = mock(async () => {});
    const cleared = withFeedPriorities(withFeedPriorities(null, ["prep"]), []);
    const host = await mount(<FeedWelcomeStory policy={cleared} onDismiss={() => {}}
      onSaveRoutines={save} />);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-next]")!.click());
    expect(host.querySelectorAll('[data-starter-routine][aria-pressed="true"]')).toHaveLength(0);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-welcome-done]")!.click());
    expect(save).not.toHaveBeenCalled();
  });

  test("a full rule window cannot silently drop a new choice or overwrite existing rules", () => {
    const policy = createDefaultFeedPolicy();
    policy.windowRules.workday = Array.from({ length: MAX_WINDOW_RULES }, (_, index) =>
      ({ id: "rule-" + index, label: "Existing", match: { topics: ["ops"] }, boost: 1 }));
    expect(() => withFeedPriorities(policy, ["prep"])).toThrow("exceed the limit");
    expect(policy.windowRules.workday).toHaveLength(MAX_WINDOW_RULES);
    policy.windowRules.workday.pop();
    const next = withFeedPriorities(policy, ["prep"]);
    expect(parseFeedPolicy(next)?.windowRules.workday.at(-1)?.id).toBe("welcome-prep");
  });

  test("only offers available sources and separates connection, import progress and usable context", async () => {
    const open = mock(() => {});
    const empty = { connected: true, syncing: false, itemCount: 0, lastSyncedAt: null };
    const host = await mount(
      <FeedWelcomeStory cardCount={0} onDismiss={() => {}}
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
        onDismiss={() => {}} />);
      expect(host.textContent).toContain("Check sync");
      expect(host.textContent).not.toContain("Syncing");
    }
    // Ignore a stale queue when background notifications are disabled.
    const stale = connectorFeedSummary(descriptor, connection, { featureDark: true, connectors: [pending] });
    const host = await mount(<FeedWelcomeStory cardCount={0} connectorSummaries={[stale]}
      onDismiss={() => {}} />);
    expect(host.textContent).toContain("2 imported");
  });

  test("Skip to Feed dismisses cleanly without saving routines", async () => {
    const onDismiss = mock(() => {});
    const onSaveRoutines = mock(async () => {});
    const host = await mount(
      <FeedWelcomeStory
        cardCount={0}
        onDismiss={onDismiss}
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
        onAskWithSeed={() => {}}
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
