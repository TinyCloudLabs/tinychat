// TC-4558: Model & runtime settings. TinyCloud's confidential model is the default and one tap back; a local model
// or the owner's own account is used only after a connection test; a failed test keeps what was in use; the offline
// setting follows the MVP v1 defaults; the API key reaches only the runner's test, never the saved settings.
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultTrustbotConfig, type TrustbotConfigV1, type TrustbotProvider } from "@tinyboilerplate/core";

import { installDom } from "@/test/dom";
import { MODEL_RUNTIME_STRINGS as COPY, RUNTIME_STRINGS } from "./botsStrings";
import { ModelRuntimeSettings, type ConnectionResult, type ModelRuntimeApi } from "./ModelRuntimeSettings";

let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
});

function fake(options: { initial?: TrustbotConfigV1; localRunner?: boolean; result?: ConnectionResult; saveFails?: boolean } = {}) {
  let stored = options.initial ?? defaultTrustbotConfig();
  const saves: TrustbotConfigV1[] = [];
  const tests: Array<{ provider: TrustbotProvider; apiKey: string | undefined }> = [];
  const api: ModelRuntimeApi = {
    localRunner: options.localRunner ?? true,
    load: async () => stored,
    save: async (config) => {
      saves.push(structuredClone(config));
      if (options.saveFails) throw new Error("offline");
      stored = config;
      return config;
    },
    test: async (provider, apiKey) => {
      tests.push({ provider, apiKey });
      return options.result ?? { ok: true };
    },
  };
  return { api, saves, tests };
}

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

async function render(api: ModelRuntimeApi) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => mounted!.render(<ModelRuntimeSettings api={api} />));
  await flush();
  return host;
}

const radio = (host: HTMLElement, value: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
const checked = (host: HTMLElement, name: "choice" | "offline") =>
  [...host.querySelectorAll<HTMLInputElement>(`input[type="radio"][name$="-${name}"]`)].find((input) => input.checked)?.value;
const submit = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const errorLine = (host: HTMLElement) => host.querySelector("[data-model-runtime-error]")?.textContent;

async function pick(host: HTMLElement, value: string) {
  await act(async () => { radio(host, value).click(); });
  await flush();
}

async function type(input: HTMLInputElement, value: string) {
  input.focus();
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "a" }));
  });
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

async function send(host: HTMLElement) {
  await act(async () => { submit(host).click(); });
  await flush();
}

const modelInput = (host: HTMLElement) => host.querySelector<HTMLInputElement>(`input[placeholder="${COPY.modelPlaceholder}"]`)!;
const keyInput = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="password"]')!;

describe("Model & runtime defaults", () => {
  test("TinyCloud (Confidential) is selected and in use, with its plain description and no offline setting", async () => {
    const host = await render(fake().api);
    expect(host.querySelector("h2")!.textContent).toBe("Model & runtime");
    expect(checked(host, "choice")).toBe("tinycloud-hosted");
    expect(radio(host, "tinycloud-hosted").closest("label")!.textContent).toContain("TinyCloud (Confidential)");
    expect(radio(host, "tinycloud-hosted").closest("label")!.textContent).toContain(COPY.active);
    expect(host.querySelector("[data-model-runtime-description]")!.textContent).toBe(RUNTIME_STRINGS.description({ regime: "tee" }));
    expect(host.querySelector("[data-model-runtime-form]")).toBeNull();
    expect(host.querySelector("[data-model-runtime-offline]")).toBeNull();
  });

  test("without a runner on this device, only TinyCloud's model can be picked", async () => {
    const host = await render(fake({ localRunner: false }).api);
    expect(radio(host, "local").disabled).toBe(true);
    expect(radio(host, "byo-cloud").disabled).toBe(true);
    expect(radio(host, "tinycloud-hosted").disabled).toBe(false);
    expect(host.textContent).toContain(COPY.needsDesktop);
  });
});

describe("your own AI account", () => {
  test("shows the vendor presets with a direct link to each key page and the regime in one line", async () => {
    const host = await render(fake().api);
    await pick(host, "byo-cloud");
    const select = host.querySelector<HTMLSelectElement>("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Anthropic", "OpenAI", "Google Gemini", "OpenRouter"]);
    const link = () => host.querySelector<HTMLAnchorElement>("[data-model-runtime-key-link]")!;
    expect(link().href).toBe("https://console.anthropic.com/settings/keys");
    expect(link().target).toBe("_blank");
    expect(host.textContent).toContain(RUNTIME_STRINGS.description({ regime: "byo-cloud", provider: "Anthropic" }));
    const pages: Record<string, string> = {
      openai: "https://platform.openai.com/api-keys",
      "google-gemini": "https://aistudio.google.com/apikey",
      openrouter: "https://openrouter.ai/keys",
    };
    for (const [vendor, url] of Object.entries(pages)) {
      await choose(select, vendor);
      expect(link().href).toBe(url);
    }
    expect(host.textContent).toContain(COPY.keyStaysHere);
  });

  test("Test and use sends the key to the runner's test only, saves non-secret settings and switches", async () => {
    const { api, saves, tests } = fake();
    const host = await render(api);
    await pick(host, "byo-cloud");
    expect(saves).toEqual([]);
    await type(keyInput(host), "sk-ant-secret");
    await type(modelInput(host), "claude-x");
    await send(host);
    expect(tests).toEqual([{ provider: { kind: "anthropic", model: "claude-x" }, apiKey: "sk-ant-secret" }]);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toEqual({ ...defaultTrustbotConfig(), provider: { kind: "anthropic", model: "claude-x" }, offlineFallback: "tinycloud-tee" });
    expect(JSON.stringify(saves)).not.toContain("sk-ant-secret");
    expect(host.textContent).toContain("TrustBot now uses Anthropic.");
    expect(checked(host, "offline")).toBe("tinycloud-tee");
    expect(keyInput(host).value).toBe("");
  });

  test("a missing key or model is caught before any test", async () => {
    const { api, tests } = fake();
    const host = await render(api);
    await pick(host, "byo-cloud");
    await type(modelInput(host), "gpt-x");
    await send(host);
    expect(errorLine(host)).toBe(COPY.needKey);
    await type(keyInput(host), "k");
    await type(modelInput(host), "");
    await send(host);
    expect(errorLine(host)).toBe(COPY.needModel);
    expect(tests).toEqual([]);
  });

  test("a failed connection test keeps the provider in use and says so in one line", async () => {
    const { api, saves } = fake({ result: { ok: false, reason: "The key was refused." } });
    const host = await render(api);
    await pick(host, "byo-cloud");
    await type(keyInput(host), "bad");
    await type(modelInput(host), "claude-x");
    await send(host);
    expect(saves).toEqual([]);
    expect(errorLine(host)).toBe("Couldn't connect: The key was refused. TrustBot is still using TinyCloud (Confidential).");
    expect(radio(host, "tinycloud-hosted").closest("label")!.textContent).toContain(COPY.active);
  });
});

describe("local model", () => {
  test("defaults to Ollama on 127.0.0.1, tests without a key, and waits for the device when offline", async () => {
    const { api, saves, tests } = fake();
    const host = await render(api);
    await pick(host, "local");
    expect(host.querySelector<HTMLSelectElement>("select")!.value).toBe("ollama");
    expect(host.querySelector<HTMLInputElement>('input[type="url"]')!.value).toBe("http://127.0.0.1:11434");
    expect(host.textContent).toContain(RUNTIME_STRINGS.description({ regime: "local" }));
    await type(modelInput(host), "qwen3:8b");
    await send(host);
    expect(tests).toEqual([{ provider: { kind: "local-ollama", preset: "ollama", model: "qwen3:8b", baseUrl: "http://127.0.0.1:11434" }, apiKey: undefined }]);
    expect(saves[0]!.offlineFallback).toBe("wait-for-device");
    expect(checked(host, "offline")).toBe("wait-for-device");
    expect(host.querySelector("[data-model-runtime-description]")!.textContent).toBe(RUNTIME_STRINGS.description({ regime: "local" }));
  });

  test("another server preset fills its own address; an address off this computer is refused", async () => {
    const { api, tests } = fake();
    const host = await render(api);
    await pick(host, "local");
    await choose(host.querySelector<HTMLSelectElement>("select")!, "lm-studio");
    const address = host.querySelector<HTMLInputElement>('input[type="url"]')!;
    expect(address.value).toBe("http://127.0.0.1:1234");
    await type(address, "http://192.168.1.10:1234");
    await type(modelInput(host), "m");
    await send(host);
    expect(errorLine(host)).toBe(COPY.badAddress);
    expect(tests).toEqual([]);
  });
});

describe("switching back and offline fallback", () => {
  const local: TrustbotConfigV1 = {
    ...defaultTrustbotConfig(),
    provider: { kind: "local-openai-compat", preset: "mlx", model: "m", baseUrl: "http://127.0.0.1:8080" },
    offlineFallback: "wait-for-device",
  };

  test("opens on the provider in use, with its form filled in", async () => {
    const host = await render(fake({ initial: local }).api);
    expect(checked(host, "choice")).toBe("local");
    expect(host.querySelector<HTMLSelectElement>("select")!.value).toBe("mlx");
    expect(modelInput(host).value).toBe("m");
  });

  test("back to TinyCloud is one tap, with no test, and the offline setting returns to its default", async () => {
    const { api, saves, tests } = fake({ initial: local });
    const host = await render(api);
    await pick(host, "tinycloud-hosted");
    expect(tests).toEqual([]);
    expect(saves).toEqual([{ ...local, provider: { kind: "tinycloud-hosted" }, offlineFallback: "tinycloud-tee" }]);
    expect(checked(host, "choice")).toBe("tinycloud-hosted");
    expect(host.textContent).toContain("TrustBot now uses TinyCloud (Confidential).");
    expect(host.querySelector("[data-model-runtime-offline]")).toBeNull();
  });

  test("the owner can turn on TinyCloud fallback for a local model, and it is saved", async () => {
    const { api, saves } = fake({ initial: local });
    const host = await render(api);
    await pick(host, "tinycloud-tee");
    expect(saves).toEqual([{ ...local, offlineFallback: "tinycloud-tee" }]);
    expect(checked(host, "offline")).toBe("tinycloud-tee");
  });

  test("a save that fails keeps the provider in use selected", async () => {
    const { api } = fake({ initial: local, saveFails: true });
    const host = await render(api);
    await pick(host, "tinycloud-hosted");
    expect(errorLine(host)).toBe(COPY.saveFailed);
    expect(checked(host, "choice")).toBe("local");
  });
});

describe("the local server's models", () => {
  const options = (host: HTMLElement) => [...host.querySelectorAll("datalist option")].map((option) => option.getAttribute("value"));
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });

  test("are suggested for the address typed, and a server that is off suggests none", async () => {
    const asked: string[] = [];
    const { api } = fake();
    api.listLocalModels = async (baseUrl) => {
      asked.push(baseUrl);
      if (baseUrl.endsWith(":1234")) throw new Error("unreachable");
      return ["qwen3:8b", "llama3.2:latest"];
    };
    const host = await render(api);
    await settle();
    expect(asked).toEqual([]);
    await pick(host, "local");
    await settle();
    expect(asked).toEqual(["http://127.0.0.1:11434"]);
    expect(options(host)).toEqual(["qwen3:8b", "llama3.2:latest"]);
    expect(modelInput(host).getAttribute("list")).toBe(host.querySelector("datalist")!.id);
    await choose(host.querySelector<HTMLSelectElement>("select")!, "lm-studio");
    await settle();
    expect(options(host)).toEqual([]);
    await type(host.querySelector<HTMLInputElement>('input[type="url"]')!, "http://192.168.1.10:1234");
    await settle();
    expect(asked).toEqual(["http://127.0.0.1:11434", "http://127.0.0.1:1234"]);
  });
});
