// Settings → Voice notes on an iPhone that runs more than one local model: Apple Speech (built into iOS), then the
// downloadable models this iPhone's memory runs, in native's order. Models the iPhone cannot run are never listed.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { FINAL_COPY } from "@/capture/recorder/final/finalCopy";
import { localModelGuide, modelActionLabel } from "@/capture/recorder/final/localModelGuide";
import { deviceName } from "@/lib/platform";
import {
  APPLE_SPEECH_MODEL_ID, localModelName, selectedLocalModelId,
  type IosLocalModelId, type OnDeviceSttModel, type OnDeviceSttStatus,
} from "@/lib/voiceNotes/onDeviceStt";
import {
  cancelLocalModelDownload, downloadLocalModel, downloadOnDeviceModel, iosMegabytes, onDeviceSttStore, removeLocalModel,
  selectLocalModel,
} from "@/lib/voiceNotes/onDeviceSttStore";

export const IOS_PICKER_COPY = {
  heading: () => `Local model on ${deviceName("ios")}`,
  foregroundOnly: "Runs while app is open",
  builtIn: "Built into iOS",
  download: "Download",
  cancel: "Cancel",
  remove: "Remove",
  checking: "Checking…",
  removed: (label: string, wasActive: boolean) => (wasActive ? `Removed ${label}. Using Apple Speech.` : `Removed ${label}.`),
};

const percentOf = (model: OnDeviceSttModel) =>
  model.totalBytes > 0 ? Math.min(100, Math.round((model.bytes / model.totalBytes) * 100)) : null;

/** The row's second line: its size or download, and when it runs. */
function rowDetail(model: OnDeviceSttModel, status: OnDeviceSttStatus, error: string | null): string {
  const parts: string[] = [];
  if (model.builtIn) {
    parts.push(status.appleSpeech === "ready"
      ? IOS_PICKER_COPY.builtIn
      : localModelGuide({ ...status, selectedModel: APPLE_SPEECH_MODEL_ID }, { start: () => undefined, error: null }).reason);
  } else if (error) {
    parts.push(error);
  } else {
    switch (model.state) {
      case "ready": parts.push(iosMegabytes(model.totalBytes)); break;
      case "failed": parts.push(model.error ? `Couldn't download: ${model.error}` : "Couldn't download"); break;
      case "verifying":
      case "checking": parts.push(IOS_PICKER_COPY.checking); break;
      case "queued":
      case "downloading": {
        const percent = percentOf(model);
        parts.push(percent === null ? `Downloading… ${iosMegabytes(model.totalBytes)}` : `Downloading · ${percent}%`);
        break;
      }
      case "absent": parts.push(iosMegabytes(model.totalBytes)); break;
    }
  }
  if (model.foregroundOnly) parts.push(IOS_PICKER_COPY.foregroundOnly);
  return parts.join(" · ");
}

/** The radio group, with each model's Download, Cancel or Remove kept outside its radio's tap target. */
export function IosLocalModelPicker({ status }: { status: OnDeviceSttStatus }) {
  const headingId = useId();
  const groupName = useId();
  const errors = useSyncExternalStore(onDeviceSttStore.subscribe, onDeviceSttStore.localModelErrors, onDeviceSttStore.localModelErrors);
  const appleDownloadError = useSyncExternalStore(onDeviceSttStore.subscribe, onDeviceSttStore.downloadError, onDeviceSttStore.downloadError);
  const [announcement, setAnnouncement] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const radios = useRef(new Map<string, HTMLInputElement>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const selected = selectedLocalModelId(status);
  const models = status.models.filter((model) => typeof model.builtIn === "boolean");
  const transcribing = status.queue.some((job) => job.state === "running");

  const choose = (id: IosLocalModelId) => {
    if (id === selected) return;
    setActionError(null);
    setAnnouncement("");
    void selectLocalModel(id).then((error) => { if (mounted.current && error) setActionError(error); });
  };
  const download = (id: IosLocalModelId) => {
    setActionError(null);
    setAnnouncement("");
    // The user asked for this model: once it is on the iPhone and checked, it is the one in use.
    void downloadLocalModel(id).then((error) => {
      if (!mounted.current || error !== null) return;
      const row = onDeviceSttStore.snapshot().models.find((model) => model.id === id);
      if (row?.state === "ready") void selectLocalModel(id).then((selectError) => { if (mounted.current && selectError) setActionError(selectError); });
    });
  };
  const cancel = (id: IosLocalModelId) => {
    setActionError(null);
    void cancelLocalModelDownload(id).then((error) => { if (mounted.current && error) setActionError(error); });
  };
  const remove = (model: OnDeviceSttModel) => {
    const id = model.id as IosLocalModelId;
    const wasActive = id === selected;
    setActionError(null);
    setAnnouncement("");
    void removeLocalModel(id).then((error) => {
      if (!mounted.current) return;
      if (error) { setActionError(error); return; }
      setAnnouncement(IOS_PICKER_COPY.removed(localModelName(model), wasActive));
      if (wasActive) radios.current.get(APPLE_SPEECH_MODEL_ID)?.focus();
    });
  };

  return (
    <div className="flex flex-col gap-1" data-testid="ios-local-model-picker">
      <h3 id={headingId} className="text-sm font-medium">{IOS_PICKER_COPY.heading()}</h3>
      <div role="radiogroup" aria-labelledby={headingId} className="flex flex-col">
        {models.map((model) => {
          const id = model.id as IosLocalModelId;
          const name = localModelName(model);
          const error = model.builtIn ? null : errors[id] ?? null;
          const detail = rowDetail(model, status, error);
          const detailId = `${groupName}-${id}-detail`;
          const usable = model.builtIn || model.state === "ready";
          const moving = !model.builtIn && (model.state === "downloading" || model.state === "queued");
          const checking = !model.builtIn && (model.state === "verifying" || model.state === "checking");
          const failed = !model.builtIn && (error !== null || model.state === "failed");
          const appleGuide = model.builtIn && selected === APPLE_SPEECH_MODEL_ID
            ? localModelGuide(status, { start: () => void downloadOnDeviceModel(), error: appleDownloadError })
            : null;
          let action: React.ReactNode = null;
          if (model.builtIn) {
            if (appleGuide?.action && status.appleSpeech !== "ready") {
              action = <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 fine:min-h-8" onClick={appleGuide.action.run}>{modelActionLabel(appleGuide.action)}</Button>;
            }
          } else if (moving) {
            action = <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 fine:min-h-8" onClick={() => cancel(id)} aria-label={`${IOS_PICKER_COPY.cancel} ${name} download`}>{IOS_PICKER_COPY.cancel}</Button>;
          } else if (checking) {
            action = null;
          } else if (model.state === "absent" || failed) {
            action = <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 fine:min-h-8" onClick={() => download(id)} aria-label={`${failed ? FINAL_COPY.modelTryAgain : IOS_PICKER_COPY.download} ${name}`}>{failed ? FINAL_COPY.modelTryAgain : IOS_PICKER_COPY.download}</Button>;
          } else if (model.state === "ready") {
            const busy = id === selected && transcribing;
            action = <Button type="button" variant="ghost" size="sm" disabled={busy}
              className="min-h-11 min-w-11 shrink-0 text-muted-foreground fine:min-h-8"
              onClick={() => remove(model)} aria-label={`${IOS_PICKER_COPY.remove} ${name}`}>{IOS_PICKER_COPY.remove}</Button>;
          }
          return (
            <div key={id} className="flex min-h-11 items-center gap-2" data-testid={`ios-local-model-${id}`}>
              <label className={`flex min-h-11 min-w-0 flex-1 items-center gap-3 py-1 ${usable ? "cursor-pointer" : ""}`}>
                <input
                  ref={(element) => { if (element) radios.current.set(id, element); else radios.current.delete(id); }}
                  type="radio" name={groupName} value={id} className="size-4 shrink-0 accent-primary"
                  checked={selected === id} disabled={!usable} aria-describedby={detailId}
                  onChange={() => choose(id)} />
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm">{name}</span>
                  <span id={detailId} className={`text-xs ${failed ? "text-destructive" : "text-muted-foreground"}`}>{detail}</span>
                </span>
              </label>
              {action}
            </div>
          );
        })}
      </div>
      <p role="status" className="text-xs text-muted-foreground empty:hidden" data-testid="ios-local-model-announcement">{announcement}</p>
      {actionError && <p role="alert" className="text-xs text-destructive">{actionError}</p>}
    </div>
  );
}
