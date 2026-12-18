import { useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { ResponsiveSheet, ResponsiveSheetBody } from "@/components/ui/responsive-sheet";
import { PrivateCloudCharacter } from "@/home/PrivateCloudCharacter";
import { useSizeClass } from "@/lib/sizeClass";
import { BotAvatar } from "./BotAvatar";
import { CloudTintPicker } from "./CloudTintPicker";
import {
  CLOUD_ACCESSORY_OPTIONS,
  colourToCloudTint,
  shapeToCloudAccessory,
} from "./botCloudAppearance";
import { DEFAULT_BOT_COLOUR, type ColourId, type ShapeId } from "./botShapes";
import { BotRosterError, isBotName, type BotRoster, type CreateBotInput, type RosterBot } from "./botRosterApi";
import { CREATE_BOT_STRINGS as copy, MAIN_BOT_NAME, MAIN_BOT_OLD_NAME } from "./botsStrings";
import { BotHistoryApprovalNeeded } from "./historyGrant";

interface CreateBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roster: BotRoster;
  historyAvailable?: boolean;
  onCreate: (input: CreateBotInput) => Promise<RosterBot>;
  onCreated?: (bot: RosterBot) => void;
}

export function CreateBotDialog({ open, ...props }: CreateBotDialogProps) {
  return open ? <CreateBotForm {...props} /> : null;
}

function CreateBotForm({ onOpenChange, roster, historyAvailable, onCreate, onCreated }: Omit<CreateBotDialogProps, "open">) {
  const formId = useId();
  const { size } = useSizeClass();
  const [name, setName] = useState("");
  const [shape, setShape] = useState<ShapeId>("pebble");
  const [colour, setColour] = useState<ColourId>(DEFAULT_BOT_COLOUR);
  const showHistory = historyAvailable === true && roster.canCreate.private;
  const saveHistory = useRef<HTMLInputElement>(null);
  const [unconfirmed, setUnconfirmed] = useState<RosterBot | null>(null);
  const [creating, setCreating] = useState(false);
  const [serverError, setServerError] = useState("");
  const submitting = useRef(false);
  const trimmed = name.trim();
  const capped = !roster.canCreate.private && !roster.canCreate.regular;
  const max = roster.limits?.private.max;
  const capCopy = copy.cap[roster.capMode];
  const hasOtherBot = roster.bots.some(bot => bot.key !== "main");
  const mainName = roster.bots.find(bot => bot.key === "main")?.name ?? MAIN_BOT_NAME;
  const duplicate = [MAIN_BOT_OLD_NAME, ...roster.bots.map(bot => bot.name)].some(taken => taken.trim().toLowerCase() === trimmed.toLowerCase());
  const nameError = duplicate ? copy.duplicate : name && !isBotName(name) ? copy.invalidName : "";
  const disabled = capped || !trimmed || Boolean(nameError) || creating;
  const error = serverError || (capped && max !== undefined ? capCopy.atLimit(max, hasOtherBot, mainName) : nameError);

  function finish(bot: RosterBot) {
    onOpenChange(false);
    onCreated?.(bot);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || submitting.current) return;
    submitting.current = true;
    const archiveHistory = showHistory && saveHistory.current?.checked === true;
    setCreating(true);
    setServerError("");
    let bot: RosterBot;
    try {
      bot = await onCreate({ name: trimmed, shape, colour, ...(archiveHistory ? { archiveHistory: true } : {}) });
    } catch (cause) {
      // Keep the draft open and restore the form controls in finally.
      if (cause instanceof BotHistoryApprovalNeeded) return;
      if (cause instanceof BotRosterError && cause.code === "bot_limit" && max !== undefined) setServerError(capCopy.refused(max, hasOtherBot, mainName));
      else if (cause instanceof BotRosterError && cause.code === "name_taken") setServerError(copy.duplicate);
      else if (cause instanceof BotRosterError && cause.code === "invalid_name") setServerError(copy.invalidName);
      else setServerError(copy.failed);
      return;
    } finally {
      submitting.current = false;
      setCreating(false);
    }
    if (archiveHistory && bot.archiveHistory !== true) setUnconfirmed(bot);
    else finish(bot);
  }

  // An older server may have created the bot without acknowledging the history choice.
  if (unconfirmed) return (
    <ResponsiveSheet open onOpenChange={onOpenChange} title={copy.created}
      footer={<Button type="button" onClick={() => finish(unconfirmed)}>{copy.openChat}</Button>}>
      <ResponsiveSheetBody className="px-4 pb-5 pt-2">
        <p role="status" className="text-callout">{copy.historyUnconfirmed(unconfirmed.name)}</p>
      </ResponsiveSheetBody>
    </ResponsiveSheet>
  );

  return (
    <ResponsiveSheet
      open
      onOpenChange={onOpenChange}
      onOpenAutoFocus={event => { if (size === "compact") event.preventDefault(); }}
      dismissible={!creating}
      title={copy.title}
      contentProps={{ "data-create-bot-dialog": "" }}
      footer={<div className="flex w-full items-center justify-end gap-2">
        <Button type="button" variant="ghost" disabled={creating} onClick={() => onOpenChange(false)}>{copy.cancel}</Button>
        <Button type="submit" form={formId} disabled={disabled} className="rounded-full px-5">{creating ? copy.creating : copy.create}</Button>
      </div>}
    >
      <ResponsiveSheetBody className="px-4 pb-5 pt-2">
        <form id={formId} onSubmit={submit} className="space-y-5">
          <div className="flex justify-center py-2">
            <BotAvatar bot={{ name: trimmed, shape, colour }} size={96} motion="auto" interactive decorative />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${formId}-name`} className="text-meta font-medium text-muted-foreground">{copy.name}</label>
            <input
              type="text"
              placeholder={copy.name}
              className="block w-full rounded-2xl border border-input bg-surface-2/50 px-4 py-2.5 text-base text-foreground outline-none transition-colors focus:bg-background focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
              id={`${formId}-name`}
              value={name}
              autoComplete="off"
              aria-invalid={Boolean(nameError)}
              aria-describedby={error ? `${formId}-error` : undefined}
              disabled={creating}
              onChange={event => { setName(event.target.value); setServerError(""); }}
            />
            <div id={`${formId}-error`} role="status" className="text-sm text-muted-foreground empty:hidden">{error}</div>
          </div>
          {showHistory && (
            <label className="flex min-h-11 cursor-pointer items-start gap-3">
              <input ref={saveHistory} type="checkbox" autoComplete="off" disabled={creating}
                aria-labelledby={`${formId}-history`} aria-describedby={`${formId}-history-help`}
                className="mt-1 size-4 shrink-0 accent-primary" />
              <span className="space-y-1">
                <span id={`${formId}-history`} className="block text-body font-medium">{copy.saveHistory}</span>
                <span id={`${formId}-history-help`} className="block text-callout text-muted-foreground">{copy.saveHistoryHelp}</span>
              </span>
            </label>
          )}
          <fieldset disabled={creating} className="min-w-0">
            <legend className="mb-2 text-meta font-medium text-muted-foreground">Accessory</legend>
            <div className="grid grid-cols-3 gap-2">
              {CLOUD_ACCESSORY_OPTIONS.map((opt) => (
                <label
                  key={opt.shape}
                  className="relative flex min-h-16 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-border/70 bg-background/60 px-2 py-2 text-foreground transition-colors hover:bg-surface-2 has-[:checked]:border-foreground/70 has-[:checked]:bg-surface-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
                >
                  <input
                    type="radio"
                    name={`${formId}-shape`}
                    className="sr-only"
                    checked={shapeToCloudAccessory(shape) === opt.accessory}
                    aria-label={opt.label}
                    onChange={() => setShape(opt.shape)}
                  />
                  <PrivateCloudCharacter
                    mood="greeting"
                    tint={colourToCloudTint(colour)}
                    accessory={opt.accessory}
                    pixelSize={44}
                    interactive={false}
                    staticMotion
                  />
                  <span className="text-[11px] font-medium text-muted-foreground">{opt.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <CloudTintPicker name={`${formId}-colour`} colour={colour} onChange={setColour} disabled={creating} />
        </form>
      </ResponsiveSheetBody>
    </ResponsiveSheet>
  );
}
