// Model & runtime (TC-4558): which model TrustBot uses. TinyCloud's confidential model is the default and one tap
// away; a local model or the owner's own AI account is set up here, checked with a connection test, and only then
// used. A failed test keeps the provider already in use. The settings saved are non-secret (trustbot/v1/config.json);
// an API key is handed to the runner's connection test and never stored in them or kept by this component.
import { useEffect, useId, useRef, useState } from "react";
import {
  LOCAL_PRESET_URLS,
  localPresetKind,
  loopbackUrl,
  privacyRegimeFor,
  withProvider,
  type LocalPreset,
  type OfflineFallback,
  type TrustbotConfigV1,
  type TrustbotProvider,
} from "@tinyboilerplate/core";

import { Button } from "@/components/ui/button";
import { providerName, runtimeFromConfig } from "./botRuntime";
import { BYO_VENDORS, LOCAL_SERVERS, MODEL_RUNTIME_STRINGS as COPY, RUNTIME_STRINGS } from "./botsStrings";

export type ConnectionResult = { ok: true } | { ok: false; reason: string };

export interface ModelRuntimeApi {
  load(): Promise<TrustbotConfigV1>;
  /** Saves the non-secret settings and returns what was stored. */
  save(config: TrustbotConfigV1): Promise<TrustbotConfigV1>;
  /** A light check before a provider is used. The key goes only to the runner on this device. */
  test(provider: TrustbotProvider, apiKey: string | undefined): Promise<ConnectionResult>;
  /** A runner on this device can use a local model or the owner's own key; without one only TinyCloud's is offered. */
  localRunner: boolean;
  /** The models a server on this device offers. */
  listLocalModels?(baseUrl: string): Promise<string[]>;
}

type Choice = "tinycloud-hosted" | "local" | "byo-cloud";
type Vendor = keyof typeof BYO_VENDORS;

const CHOICES: readonly Choice[] = ["tinycloud-hosted", "local", "byo-cloud"];
const VENDORS = Object.keys(BYO_VENDORS) as Vendor[];
const PRESETS = Object.keys(LOCAL_SERVERS) as LocalPreset[];
const FALLBACKS: readonly OfflineFallback[] = ["tinycloud-tee", "wait-for-device"];

function choiceOf(provider: TrustbotProvider): Choice {
  const regime = privacyRegimeFor(provider.kind);
  return regime === "tee" ? "tinycloud-hosted" : regime;
}

const SEGMENT_LABEL: Record<Choice, string> = {
  "tinycloud-hosted": "Confidential",
  local: "Local",
  "byo-cloud": "API key",
};

const inputClass =
  "block w-full rounded-xl border border-input bg-transparent px-3 py-2 text-body text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ModelRuntimeSettings({ api }: { api: ModelRuntimeApi }) {
  const id = useId();
  const [config, setConfig] = useState<TrustbotConfigV1 | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [choice, setChoice] = useState<Choice>("tinycloud-hosted");
  const [vendor, setVendor] = useState<Vendor>("anthropic");
  const [preset, setPreset] = useState<LocalPreset>("ollama");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState(LOCAL_PRESET_URLS.ollama);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [localModels, setLocalModels] = useState<string[]>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** The form starts from the provider in use, so reopening settings shows what is set. */
  const adopt = (next: TrustbotConfigV1) => {
    setConfig(next);
    setChoice(choiceOf(next.provider));
    const { kind } = next.provider;
    if (kind === "anthropic" || kind === "openai" || kind === "google-gemini" || kind === "openrouter") setVendor(kind);
    if (kind === "local-ollama" || kind === "local-openai-compat") {
      const local = next.provider.preset ?? (kind === "local-ollama" ? "ollama" : "local-openai-compat");
      setPreset(local);
      setBaseUrl(next.provider.baseUrl ?? LOCAL_PRESET_URLS[local]);
    }
    setModel(next.provider.model ?? "");
  };

  useEffect(() => {
    let current = true;
    api.load().then(
      (loaded) => { if (current) adopt(loaded); },
      () => { if (current) setLoadFailed(true); },
    );
    return () => { current = false; };
  }, [api]);

  // The models the chosen local server offers, suggested as the owner types. A server that is off suggests none.
  const localBase = choice === "local" ? loopbackUrl(baseUrl) : null;
  useEffect(() => {
    setLocalModels([]);
    if (!localBase || !api.listLocalModels) return;
    let current = true;
    const timer = setTimeout(() => {
      void api.listLocalModels!(localBase).then((models) => { if (current) setLocalModels(models); }, () => {});
    }, 300);
    return () => { current = false; clearTimeout(timer); };
  }, [api, localBase]);

  if (!config) {
    return (
      <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3" data-bots-model-runtime="">
        <h2 id={`${id}-title`} className="text-headline">{COPY.title}</h2>
        {loadFailed ? <p role="alert" className="text-callout text-muted-foreground">{COPY.loadFailed}</p> : null}
      </section>
    );
  }

  const active = choiceOf(config.provider);
  const current = providerName(config.provider);

  const store = async (next: TrustbotConfigV1, label?: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.save(next);
      if (!alive.current) return false;
      adopt(saved);
      if (label) setNotice(COPY.switched(label));
      return true;
    } catch {
      if (alive.current) {
        setError(COPY.saveFailed);
        setChoice(active);
      }
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const pick = (next: Choice) => {
    setError(null);
    setNotice(null);
    setChoice(next);
    // Back to TinyCloud is one tap: nothing to set up or test.
    if (next === "tinycloud-hosted" && active !== "tinycloud-hosted") {
      void store(withProvider(config, { kind: "tinycloud-hosted" }), COPY.options["tinycloud-hosted"].label);
    }
  };

  const draft = (): TrustbotProvider | string => {
    if (!model.trim()) return COPY.needModel;
    if (choice === "local") {
      const url = loopbackUrl(baseUrl);
      if (!url) return COPY.badAddress;
      return { kind: localPresetKind(preset), preset, model: model.trim(), baseUrl: url };
    }
    if (!apiKey.trim()) return COPY.needKey;
    return { kind: vendor, model: model.trim() };
  };

  const testAndUse = async () => {
    const provider = draft();
    if (typeof provider === "string") {
      setError(provider);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    let result: ConnectionResult;
    try {
      result = await api.test(provider, choice === "byo-cloud" ? apiKey.trim() : undefined);
    } catch (thrown) {
      result = { ok: false, reason: thrown instanceof Error ? thrown.message : String(thrown) };
    }
    if (!alive.current) return;
    if (!result.ok) {
      setBusy(false);
      setError(COPY.testFailed(result.reason, current));
      return;
    }
    if (await store(withProvider(config, provider), providerName(provider))) setApiKey("");
  };

  const setFallback = (offlineFallback: OfflineFallback) => {
    if (offlineFallback !== config.offlineFallback) void store({ ...config, offlineFallback });
  };

  const vendorInfo = BYO_VENDORS[vendor];
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-4" data-bots-model-runtime="">
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-headline">{COPY.title}</h2>
        <p className="text-callout text-muted-foreground" data-model-runtime-description="">
          {RUNTIME_STRINGS.description(runtimeFromConfig(config, "device"))}
        </p>
      </div>
      <fieldset disabled={busy} className="relative flex flex-col gap-2 border-0 p-0">
        <legend className="sr-only">{COPY.title}</legend>
        <div className="grid grid-cols-[1.25fr_0.85fr_0.9fr] gap-1 rounded-xl border border-border bg-surface-2 p-1">
          {CHOICES.map((option) => {
            const disabled = option !== "tinycloud-hosted" && !api.localRunner;
            const selected = choice === option;
            return (
              <label
                key={option}
                className={`relative flex items-center justify-center rounded-[9px] px-1.5 py-1.5 text-center text-meta transition-all has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
                  selected
                    ? "bg-card font-medium text-foreground shadow-xs"
                    : "font-normal text-muted-foreground hover:text-foreground"
                } ${disabled ? "opacity-50" : "cursor-pointer"}`}
              >
                <input
                  type="radio"
                  name={`${id}-choice`}
                  value={option}
                  checked={selected}
                  disabled={disabled}
                  onChange={() => pick(option)}
                  aria-describedby={`${id}-${option}`}
                  className="sr-only"
                />
                <span aria-hidden className="truncate">{SEGMENT_LABEL[option]}</span>
                <span className="sr-only">
                  {COPY.options[option].label}
                  {active === option ? ` ${COPY.active}` : ""}
                </span>
              </label>
            );
          })}
        </div>
        <div className="relative flex flex-col gap-1">
          {CHOICES.map((option) => {
            const disabled = option !== "tinycloud-hosted" && !api.localRunner;
            const showLine = choice === option || (!api.localRunner && option === "local");
            return (
              <p
                key={option}
                id={`${id}-${option}`}
                className={showLine ? "text-meta text-muted-foreground" : "sr-only"}
              >
                {disabled ? COPY.needsDesktop : COPY.options[option].description}
              </p>
            );
          })}
        </div>
      </fieldset>

      {choice !== "tinycloud-hosted" ? (
        <form
          className="flex flex-col gap-3"
          data-model-runtime-form={choice}
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void testAndUse();
          }}
        >
          {choice === "byo-cloud" ? (
            <>
              <label className="flex flex-col gap-1.5">
                <span className="text-callout">{COPY.vendor}</span>
                <select value={vendor} disabled={busy} onChange={(event) => setVendor(event.target.value as Vendor)} className={inputClass}>
                  {VENDORS.map((key) => <option key={key} value={key}>{BYO_VENDORS[key].name}</option>)}
                </select>
              </label>
              <p className="text-callout text-muted-foreground">{RUNTIME_STRINGS.description({ regime: "byo-cloud", provider: vendorInfo.name })}</p>
              <label className="flex flex-col gap-1.5">
                <span className="flex flex-wrap items-baseline justify-between gap-2 text-callout">
                  <span>{COPY.apiKey}</span>
                  <a href={vendorInfo.keyUrl} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-2 hover:underline" data-model-runtime-key-link="">
                    {COPY.getKey(vendorInfo.name)}
                  </a>
                </span>
                <input
                  type="password"
                  value={apiKey}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setApiKey(event.target.value)}
                  className={inputClass}
                />
                <span className="text-callout text-muted-foreground">{vendorInfo.hint} {COPY.keyStaysHere}</span>
              </label>
            </>
          ) : (
            <>
              <label className="flex flex-col gap-1.5">
                <span className="text-callout">{COPY.localServer}</span>
                <select
                  value={preset}
                  disabled={busy}
                  onChange={(event) => {
                    const next = event.target.value as LocalPreset;
                    setPreset(next);
                    setBaseUrl(LOCAL_PRESET_URLS[next]);
                  }}
                  className={inputClass}
                >
                  {PRESETS.map((key) => <option key={key} value={key}>{LOCAL_SERVERS[key]}</option>)}
                </select>
              </label>
              <p className="text-callout text-muted-foreground">{RUNTIME_STRINGS.description({ regime: "local" })}</p>
              <details>
                <summary className="cursor-pointer text-callout">{COPY.customEndpoint}</summary>
                <label className="mt-2 flex flex-col gap-1.5">
                  <span className="text-callout">{COPY.serverAddress}</span>
                  <input
                    type="url"
                    value={baseUrl}
                    disabled={busy}
                    spellCheck={false}
                    autoCapitalize="none"
                    onChange={(event) => setBaseUrl(event.target.value)}
                    className={inputClass}
                  />
                </label>
              </details>
            </>
          )}
          <label className="flex flex-col gap-1.5">
            <span className="text-callout">{COPY.model}</span>
            <input
              type="text"
              value={model}
              disabled={busy}
              placeholder={COPY.modelPlaceholder}
              list={localModels.length > 0 ? `${id}-models` : undefined}
              spellCheck={false}
              autoCapitalize="none"
              onChange={(event) => setModel(event.target.value)}
              className={inputClass}
            />
            {localModels.length > 0 ? (
              <datalist id={`${id}-models`}>{localModels.map((name) => <option key={name} value={name} />)}</datalist>
            ) : null}
          </label>
          <div>
            <Button type="submit" disabled={busy}>{busy ? COPY.testing : COPY.testAndUse}</Button>
          </div>
        </form>
      ) : null}

      {error ? <p role="alert" className="text-callout text-muted-foreground" data-model-runtime-error="">{error}</p> : null}
      {notice ? <p role="status" className="text-callout text-muted-foreground">{notice}</p> : null}

      {active !== "tinycloud-hosted" ? (
        <fieldset disabled={busy} className="flex flex-col gap-1 border-0 p-0" data-model-runtime-offline="">
          <legend className="mb-1 text-callout font-medium">{COPY.offlineTitle}</legend>
          {FALLBACKS.map((option) => (
            <label key={option} className="flex cursor-pointer items-start gap-3 rounded-xl px-1 py-2">
              <input
                type="radio"
                name={`${id}-offline`}
                value={option}
                checked={config.offlineFallback === option}
                onChange={() => setFallback(option)}
                aria-describedby={`${id}-offline-${option}`}
                className="mt-1 size-4 shrink-0 accent-primary"
              />
              <span className="flex min-w-0 flex-col">
                <span className="text-body">{COPY.offline[option].label}</span>
                <span id={`${id}-offline-${option}`} className="text-callout text-muted-foreground">{COPY.offline[option].description}</span>
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
    </section>
  );
}

export default ModelRuntimeSettings;
