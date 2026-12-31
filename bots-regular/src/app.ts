// The internal API of the regular runtime: createApp from bots/, for calls signed for the `regular` environment, with
// the legacy owner header turned off.

import { type AppOptions, createApp } from "../../bots/src/server";
import { defaultRuntimeDescriptor } from "../../bots/src/tcap/index";

export type RegularAppOptions = Pick<AppOptions, "secret" | "accounts" | "bots" | "manifest" | "stateHandler" | "runtimeDescriptor">;

export function regularApp(options: RegularAppOptions) {
  const runtimeDescriptor = options.runtimeDescriptor ?? defaultRuntimeDescriptor("regular", {
    runtime: "gke-sandbox",
    teeHost: false,
    privacyRegime: "byo-cloud",
    capabilities: { sovereignState: Boolean(options.stateHandler), cardInvariants: true, reportCards: false },
  });
  return createApp({
    ...options,
    environment: "regular",
    acceptLegacyOwnerHeader: false,
    runtimeDescriptor,
  });
}
