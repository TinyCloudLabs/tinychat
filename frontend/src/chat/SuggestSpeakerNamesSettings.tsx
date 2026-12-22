// Settings → Voice notes: whether a transcribed voice note gets names suggested for its speakers on its own.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { useContext, useEffect, useState } from "react";
import { PlatformContext } from "@/lib/platform";

import { SPEAKER_NAMES_COPY as COPY } from "@/capture/library/speakerNamesCopy";
import { VoiceprintInviteButton } from "@/capture/library/VoiceprintInviteButton";
import { voiceprintNamingEnabled } from "@/lib/speakerNaming/voiceprintFeature";
import { readSuggestSpeakerNames, writeSuggestSpeakerNames } from "@/lib/speakerNaming/suggestSpeakerNames";

export function SuggestSpeakerNamesSettings({ tcw, openkeyHost }: { tcw: TinyCloudWeb; openkeyHost?: string }) {
  // null until the synced value is read: the control stays disabled rather than showing the default.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const platform = useContext(PlatformContext);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    readSuggestSpeakerNames(tcw)
      .then((value) => live && setEnabled(value))
      .catch(() => live && setError(COPY.settingUnread));
    return () => {
      live = false;
    };
  }, [tcw]);

  const change = async (next: boolean) => {
    const previous = enabled;
    setEnabled(next);
    setSaving(true);
    setError(null);
    try {
      await writeSuggestSpeakerNames(tcw, next);
    } catch {
      setEnabled(previous);
      setError(COPY.settingUnsaved);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 flex flex-col gap-2 text-callout">
      <label className="flex min-h-11 items-center gap-3">
        <input
          type="checkbox"
          className="size-5"
          checked={enabled === true}
          disabled={enabled === null || saving}
          onChange={(event) => void change(event.currentTarget.checked)}
          data-testid="suggest-speaker-names-toggle"
        />
        <span>{COPY.setting}</span>
      </label>
      <p className="text-muted-foreground">{voiceprintNamingEnabled() ? COPY.settingHelpWithVoiceprints : COPY.settingHelp}</p>
      {platform === "tauri" && <p className="text-muted-foreground">{COPY.localHelp}</p>}
      {voiceprintNamingEnabled() && openkeyHost && <VoiceprintInviteButton tcw={tcw} openkeyHost={openkeyHost} variant="inline" />}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}
