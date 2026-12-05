import { lazy, Suspense } from "react";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { cn } from "@/lib/utils";
import { useNavKind } from "@/shell/navItems";
import { ONE_NAV_ENABLED } from "@/shell/navPins";
import { PAGE_COLUMN, PageHeader, SettingsGear } from "@/shell/PageHeader";

const MeetingSourcesFeature = lazy(() => import("@/capture/meetingSources/MeetingSourcesDialog").then((m) => ({ default: m.MeetingSourcesFeature })));
const MeetingSourcesInline = lazy(() => import("@/capture/meetingSources/MeetingSourcesDialog").then((m) => ({ default: m.MeetingSourcesInline })));

// Health spike (TC-525): development-only, and only in builds with VITE_EXO_HEALTH_SPIKE=true (the rule of
// healthSpikeEnabled, written out so Vite can inline it: a normal build drops the card's chunk entirely).
const HealthSpikeSection = import.meta.env.VITE_EXO_HEALTH_SPIKE === "true"
  ? lazy(() => import("./HealthSpikeSection").then((m) => ({ default: m.HealthSpikeSection })))
  : null;
// TC-524 location spike: a developer card, in the bundle only when the build sets VITE_EXO_LOCATION_SPIKE=true.
// Vite inlines the flag, so in every other build this is `null` and the chunk is never emitted.
const LocationSpikeSection =
  import.meta.env.VITE_EXO_LOCATION_SPIKE === "true" ? lazy(() => import("./LocationSpikeSection")) : null;

interface ConnectorsPageProps {
  tcw: TinyCloudWeb;
  backendUrl: string;
  sessionStore: SessionStore;
}

/**
 * Connectors (TC-761): the meeting sources a user connects and syncs, one page
 * and one of the app's three destinations. Capture (recording, uploads, the
 * notetaker) and the Library moved to Capture, so this is the Meeting sources
 * view (the same one Capture's Connect meetings opens, with its one How it
 * works) and, in builds that ask for them, the development spikes.
 *
 * There is no back affordance: it is a destination, and the shell's navigation
 * is always on screen.
 */
export function ConnectorsPage({ tcw, backendUrl, sessionStore }: ConnectorsPageProps) {
  const nav = useNavKind();
  return (
    // `relative` makes this scroller the containing block for absolutely
    // positioned descendants (the `sr-only` form labels). Without it they
    // resolve against the initial containing block, escape the scroller and
    // stretch the document, so the whole app shell scrolls.
    <div className="relative h-full overflow-y-auto" data-scroll-root>
      {!ONE_NAV_ENABLED && (
        <PageHeader title="Connectors" trailing={nav === "tabbar" ? <SettingsGear /> : undefined} className={PAGE_COLUMN} />
      )}
      <div className={cn(PAGE_COLUMN, "pb-[max(1.5rem,env(safe-area-inset-bottom))] [html[data-pill]_&]:pb-[calc(var(--tc-bottom-chrome)+1rem)]", ONE_NAV_ENABLED && "pt-4")}>
        <div className={cn("flex flex-col gap-4", !ONE_NAV_ENABLED && "mt-1")}>
          {HealthSpikeSection && (
            <Suspense fallback={null}>
              <HealthSpikeSection tcw={tcw} />
            </Suspense>
          )}
          {LocationSpikeSection && (
            <Suspense fallback={null}>
              <LocationSpikeSection tcw={tcw} />
            </Suspense>
          )}
          <Suspense fallback={null}>
            {ONE_NAV_ENABLED ? (
              <MeetingSourcesInline tcw={tcw} backendUrl={backendUrl} sessionStore={sessionStore} />
            ) : (
              <MeetingSourcesFeature tcw={tcw} backendUrl={backendUrl} sessionStore={sessionStore} />
            )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}
