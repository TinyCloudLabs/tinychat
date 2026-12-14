import { useState } from "react";
import { SlidersHorizontalIcon } from "lucide-react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import { activeTimeWindow } from "./engine";
import { TuneFeedSheet } from "./TuneFeedSheet";
import { useFeedPolicy } from "./useFeedPolicy";
import { useLearnSetting } from "../ranker/useLearnSetting";

export function FeedPolicySettings({ tcw }: { tcw: TinyCloudWeb }) {
  const { stored, loading, save, clear } = useFeedPolicy(tcw, true);
  const learnOrder = useLearnSetting(tcw, true);
  const [open, setOpen] = useState(false);

  const activeWindow = stored ? activeTimeWindow(stored.policy, Date.now()) : null;

  return (
    <SectionCard icon={SlidersHorizontalIcon} title="Feed algorithm">
      <p className="text-xs leading-relaxed text-muted-foreground">
        Describe in plain language what should surface in the morning, workday, and evening. Saved privately in your account and shared read-only with connected curator agents.
      </p>

      {loading ? (
        <p className="mt-3 text-xs text-muted-foreground">Loading feed preferences…</p>
      ) : stored ? (
        <div className="mt-3 space-y-1 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">
            {stored.policy.name}
            {activeWindow ? ` · ${activeWindow.label} (${activeWindow.start}–${activeWindow.end})` : ""}
          </p>
          <p>
            {stored.policy.recipes.length}{" "}
            {stored.policy.recipes.length === 1 ? "curator recipe" : "curator recipes"} · Version{" "}
            <span className="tnum font-mono">{stored.version}</span>
          </p>
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">
          Default order active (most recent first).
        </p>
      )}

      <div className="mt-3">
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          {stored ? "Tune feed" : "Set up feed rhythm"}
        </Button>
      </div>

      <TuneFeedSheet
        open={open}
        onOpenChange={setOpen}
        policy={stored?.policy ?? null}
        promptText={stored?.promptText ?? ""}
        learnOrder={learnOrder}
        connectedSources={["feed-overnight"]}
        onApply={async (nextPolicy, nextPrompt) => {
          await save(nextPolicy, nextPrompt);
        }}
        onReset={async () => {
          await clear();
        }}
      />
    </SectionCard>
  );
}
