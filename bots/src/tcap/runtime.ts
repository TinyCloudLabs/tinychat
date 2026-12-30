// TCAP v1 runtime descriptors, privacy regimes, and turn event contract.
// Shared byte-for-byte between bots/src/tcap/ and packages/core/src/tcap/.

export const TCAP_VERSION = 1 as const;
export const TCAP_CAPABILITIES_PATH = "/v1/tcap/capabilities" as const;

export const TCAP_RUNTIMES = ["phala-tdx", "gke-sandbox", "local-byo"] as const;
export type TcapRuntimeKind = (typeof TCAP_RUNTIMES)[number];

export const TCAP_ENVIRONMENTS = ["private", "regular", "local"] as const;
export type TcapEnvironment = (typeof TCAP_ENVIRONMENTS)[number];

/** Where model inference runs, matching trustbot-config.ts and bots/src/providers/types.ts. */
export const PRIVACY_REGIMES = ["local", "tee", "byo-cloud"] as const;
export type PrivacyRegime = (typeof PRIVACY_REGIMES)[number];
export type TcapPrivacyRegime = PrivacyRegime;

export const TCAP_TURN_MODES = ["interactive", "background"] as const;
export type TcapTurnMode = (typeof TCAP_TURN_MODES)[number];

export const TCAP_TURN_EVENT_TYPES = ["status", "delta", "activity", "step", "done", "error"] as const;
export type TcapTurnEventType = (typeof TCAP_TURN_EVENT_TYPES)[number];

export type TcapTurnEvent =
  | { readonly event: "status"; readonly data: { readonly state: "starting" | "working" } }
  | { readonly event: "delta"; readonly data: { readonly text: string } }
  | {
      readonly event: "activity";
      readonly data: {
        readonly type: "activity";
        readonly id: string;
        readonly verb: string;
        readonly count: number;
        readonly at: string;
        readonly targetKey?: string;
      };
    }
  | { readonly event: "step"; readonly data: { readonly step: string; readonly host?: string } }
  | { readonly event: "done"; readonly data: { readonly messageId: string; readonly offers?: ReadonlyArray<Record<string, unknown>> } }
  | { readonly event: "error"; readonly data: { readonly code: string; readonly message: string } };

export interface TcapCapabilities {
  /** Exact-terms SHA-256 digest (`termsOf`) enforced on ask/action decisions. */
  readonly exactTerms: boolean;
  /** Per-bot sovereign state endpoints available on this runtime. */
  readonly sovereignState: boolean;
  /** Card comments and timed snooze supported on this runtime. */
  readonly cardInvariants: boolean;
  /** Structured 4-part report cards supported in private feed posts. */
  readonly reportCards: boolean;
  /** Per-turn idle override (`idleOverrideMs`) available for background wakes. */
  readonly backgroundWakes: boolean;
}

export interface TcapRuntimeDescriptor {
  readonly tcapVersion: typeof TCAP_VERSION;
  readonly runtime: TcapRuntimeKind;
  readonly environment: TcapEnvironment;
  /** True only when the bot sandbox host itself executes inside an attested hardware TEE (Phala TDX). */
  readonly teeHost: boolean;
  /** Honest inference privacy classification; non-TEE runtimes never advertise `tee`. */
  readonly privacyRegime: PrivacyRegime;
  readonly capabilities: TcapCapabilities;
}

export function isTcapRuntimeKind(value: unknown): value is TcapRuntimeKind {
  return typeof value === "string" && (TCAP_RUNTIMES as readonly string[]).includes(value);
}

export function isTcapEnvironment(value: unknown): value is TcapEnvironment {
  return typeof value === "string" && (TCAP_ENVIRONMENTS as readonly string[]).includes(value);
}

export function isTcapPrivacyRegime(value: unknown): value is PrivacyRegime {
  return typeof value === "string" && (PRIVACY_REGIMES as readonly string[]).includes(value);
}

export function isTcapTurnMode(value: unknown): value is TcapTurnMode {
  return typeof value === "string" && (TCAP_TURN_MODES as readonly string[]).includes(value);
}

/** Honest inference privacy regime for a configured model provider kind. */
export function privacyRegimeForProvider(providerKind: string | undefined): PrivacyRegime {
  if (providerKind === "local-ollama" || providerKind === "local-openai-compat") return "local";
  if (!providerKind || providerKind === "tinycloud-hosted") return "tee";
  return "byo-cloud";
}

export interface RuntimeDescriptorOverrides {
  readonly runtime?: TcapRuntimeKind;
  readonly teeHost?: boolean;
  readonly privacyRegime?: PrivacyRegime;
  readonly capabilities?: Partial<TcapCapabilities>;
}

/** Builds an honest TCAP v1 runtime descriptor with environment-appropriate defaults. */
export function defaultRuntimeDescriptor(
  environment: TcapEnvironment,
  overrides: RuntimeDescriptorOverrides = {},
): TcapRuntimeDescriptor {
  const base: Omit<TcapRuntimeDescriptor, "tcapVersion" | "capabilities"> =
    environment === "private"
      ? { runtime: "phala-tdx", environment: "private", teeHost: true, privacyRegime: "tee" }
      : environment === "regular"
        ? { runtime: "gke-sandbox", environment: "regular", teeHost: false, privacyRegime: "byo-cloud" }
        : { runtime: "local-byo", environment: "local", teeHost: false, privacyRegime: "local" };

  return {
    tcapVersion: TCAP_VERSION,
    runtime: overrides.runtime ?? base.runtime,
    environment: base.environment,
    teeHost: overrides.teeHost ?? base.teeHost,
    privacyRegime: overrides.privacyRegime ?? base.privacyRegime,
    capabilities: {
      exactTerms: overrides.capabilities?.exactTerms ?? true,
      sovereignState: overrides.capabilities?.sovereignState ?? false,
      cardInvariants: overrides.capabilities?.cardInvariants ?? false,
      reportCards: overrides.capabilities?.reportCards ?? false,
      backgroundWakes: overrides.capabilities?.backgroundWakes ?? true,
    },
  };
}

export function isTcapRuntimeDescriptor(value: unknown): value is TcapRuntimeDescriptor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.tcapVersion !== TCAP_VERSION
    || !isTcapRuntimeKind(candidate.runtime)
    || !isTcapEnvironment(candidate.environment)
    || typeof candidate.teeHost !== "boolean"
    || !isTcapPrivacyRegime(candidate.privacyRegime)
  ) {
    return false;
  }
  const caps = candidate.capabilities;
  if (typeof caps !== "object" || caps === null || Array.isArray(caps)) return false;
  const c = caps as Record<string, unknown>;
  return (
    typeof c.exactTerms === "boolean"
    && typeof c.sovereignState === "boolean"
    && typeof c.cardInvariants === "boolean"
    && typeof c.reportCards === "boolean"
    && typeof c.backgroundWakes === "boolean"
  );
}
