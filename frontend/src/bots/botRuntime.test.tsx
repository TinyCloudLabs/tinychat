// TC-4558: the line above TrustBot's chat and the panel's environment row name the runtime in use (local model,
// TinyCloud's confidential model, or the owner's own AI account), so a confidential-model claim never shows while
// another provider answers.
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultTrustbotConfig, type TrustbotConfigV1 } from "@tinyboilerplate/core";

import { initSizeClass } from "@/lib/sizeClass";
import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import type { BotChatApi } from "./botChatApi";
import { providerName, runtimeFromConfig } from "./botRuntime";
import { BOT_ACTIVITY_STRINGS, BOTS_STRINGS, RUNTIME_STRINGS, type BotRuntime } from "./botsStrings";
import type { ControllerBot } from "./BotsChat";
import type { ModelRuntimeApi } from "./ModelRuntimeSettings";

// Radix portals do not attach in happy-dom: the sheet is an inline stand-in, put back when this file is done.
const actualSheet = { ...(await import("../components/ui/responsive-sheet")) };
afterAll(() => {
  mock.module("../components/ui/responsive-sheet", () => actualSheet);
});
mock.module("../components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; footer?: ReactNode }) =>
    props.open ? <div role="dialog"><h2>{props.title}</h2>{props.children}<div>{props.footer}</div></div> : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
const { BotsChat } = await import("./BotsChat");

const LOCAL: BotRuntime = { regime: "local" };
const TEE: BotRuntime = { regime: "tee" };
const BYO: BotRuntime = { regime: "byo-cloud", provider: "Anthropic", runner: "device" };

describe("runtime strings", () => {
  test("the header line for each regime", () => {
    expect(RUNTIME_STRINGS.header(LOCAL)).toBe("Runs locally on this device.");
    expect(RUNTIME_STRINGS.header(TEE)).toBe("Runs on a confidential model.");
    expect(RUNTIME_STRINGS.header(TEE)).toBe(BOTS_STRINGS.modelLine);
    expect(RUNTIME_STRINGS.header(BYO)).toBe("Runs on Anthropic using your account.");
  });

  test("the panel row for each regime", () => {
    expect(RUNTIME_STRINGS.panelRow(LOCAL, false)).toBe("This device · Local model");
    expect(RUNTIME_STRINGS.panelRow(TEE, false)).toBe("TinyCloud TEE · asleep");
    expect(RUNTIME_STRINGS.panelRow(TEE, true)).toBe("TinyCloud TEE · awake");
    expect(RUNTIME_STRINGS.panelRow(BYO, false)).toBe("This device · Anthropic");
    expect(RUNTIME_STRINGS.panelRow({ ...BYO, provider: "OpenAI", runner: "cloud" }, true)).toBe("Cloud · OpenAI");
  });

  test("the settings description for each regime", () => {
    expect(RUNTIME_STRINGS.description(LOCAL)).toBe(
      "Your chats and TinyCloud data stay on this device for inference. Nothing is sent to an external AI provider.",
    );
    expect(RUNTIME_STRINGS.description(TEE)).toBe("Runs in hardware-isolated cloud compute. Your prompts are not used for training.");
    expect(RUNTIME_STRINGS.description(BYO)).toBe(
      "Prompts and any TinyCloud data TrustBot reads are sent directly to Anthropic under your Anthropic account terms, outside TinyCloud's confidential enclave.",
    );
  });

  test("a private bot's environment row names its runtime (TinyCloud TEE by default); a regular bot's is unchanged", () => {
    expect(BOT_ACTIVITY_STRINGS.environmentRow("private", false)).toBe("TinyCloud TEE · asleep");
    expect(BOT_ACTIVITY_STRINGS.environmentRow("private", false, LOCAL)).toBe("This device · Local model");
    expect(BOT_ACTIVITY_STRINGS.environmentRow("private", true, BYO)).toBe("This device · Anthropic");
    expect(BOT_ACTIVITY_STRINGS.environmentRow("regular", true, BYO)).toBe("Regular · awake");
  });

  test("the runtime for saved settings", () => {
    const config = (provider: TrustbotConfigV1["provider"]) => ({ provider });
    expect(runtimeFromConfig(config({ kind: "tinycloud-hosted" }), "cloud")).toEqual(TEE);
    expect(runtimeFromConfig(config({ kind: "local-ollama", model: "q" }), "device")).toEqual(LOCAL);
    expect(runtimeFromConfig(config({ kind: "google-gemini", model: "g" }), "device")).toEqual({ regime: "byo-cloud", provider: "Google Gemini", runner: "device" });
    expect(providerName({ kind: "local-openai-compat", preset: "llama-cpp" })).toBe("llama.cpp");
    expect(providerName({ kind: "openrouter" })).toBe("OpenRouter");
  });
});

let restore: (() => void) | undefined;
let stopSize: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  stopSize?.();
  stopSize = undefined;
  restore?.();
  restore = undefined;
});

const flush = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });

const api: BotChatApi = {
  listMessages: async () => [],
  listConversation: async () => ({ messages: [], activity: [] }),
  send: async () => {},
  readNotice: async () => null,
  acknowledgeNotice: async (_key, notice) => notice,
};

async function render(options: { runtime?: BotRuntime; runtimeApi?: ModelRuntimeApi; environment?: ControllerBot["environment"] } = {}) {
  restore = installDom();
  window.innerWidth = 1280;
  window.innerHeight = 900;
  stopSize = initSizeClass(window);
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  const main: ControllerBot = { key: "main", name: "Main", environment: options.environment ?? "private", state: "active" };
  await act(async () => mounted!.render(
    <BotsChat
      controller={{ status: "ready", roster: { bots: [main] } }}
      selected="main"
      faceOf={() => MAIN_BOT}
      history={null}
      active
      chatApi={api}
      mainRuntime={options.runtime}
      runtimeApi={options.runtimeApi}
    />,
  ));
  await flush();
  return host;
}

const header = (host: HTMLElement) => host.querySelector("[data-bot-runtime]");
async function openPanel(host: HTMLElement) {
  await act(async () => host.querySelector<HTMLButtonElement>("h1 button")!.click());
  await flush();
  return host.querySelector("[data-bot-environment]")!.textContent;
}

describe("BotView and BotPanel", () => {
  test("TinyCloud's confidential model by default", async () => {
    const host = await render();
    expect(header(host)!.textContent).toBe("Runs on a confidential model.");
    expect(header(host)!.getAttribute("data-bot-runtime")).toBe("tee");
    expect(await openPanel(host)).toBe("TinyCloud TEE · asleep");
  });

  test("a local model: no confidential-model claim", async () => {
    const host = await render({ runtime: LOCAL });
    expect(header(host)!.textContent).toBe("Runs locally on this device.");
    expect(host.textContent).not.toContain(BOTS_STRINGS.modelLine);
    expect(await openPanel(host)).toBe("This device · Local model");
  });

  test("the owner's own AI account: names the provider and makes no confidential-model claim", async () => {
    const host = await render({ runtime: BYO });
    expect(header(host)!.textContent).toBe("Runs on Anthropic using your account.");
    expect(host.textContent).not.toContain(BOTS_STRINGS.modelLine);
    expect(await openPanel(host)).toBe("This device · Anthropic");
  });

  test("a regular bot has no runtime line, whatever runtime is given", async () => {
    const host = await render({ runtime: BYO, environment: "regular" });
    expect(header(host)).toBeNull();
    expect(await openPanel(host)).toBe("Regular · asleep");
  });

  test("switching provider in Model & runtime changes the header and the row, and switching back restores them", async () => {
    let stored: TrustbotConfigV1 = { ...defaultTrustbotConfig(), provider: { kind: "openai", model: "gpt-x" } };
    const runtimeApi: ModelRuntimeApi = {
      localRunner: true,
      load: async () => stored,
      save: async (config) => (stored = config),
      test: async () => ({ ok: true }),
    };
    const host = await render({ runtimeApi });
    // Opening the panel loads the settings; the header and the row follow the provider they name.
    expect(await openPanel(host)).toBe("This device · OpenAI");
    expect(header(host)!.textContent).toBe("Runs on OpenAI using your account.");
    expect(host.querySelector("[data-bots-model-runtime]")).not.toBeNull();
    await act(async () => host.querySelector<HTMLInputElement>('input[type="radio"][value="tinycloud-hosted"]')!.click());
    await flush();
    expect(stored.provider).toEqual({ kind: "tinycloud-hosted" });
    expect(header(host)!.textContent).toBe("Runs on a confidential model.");
    expect(host.querySelector("[data-bot-environment]")!.textContent).toBe("TinyCloud TEE · asleep");
  });
});
