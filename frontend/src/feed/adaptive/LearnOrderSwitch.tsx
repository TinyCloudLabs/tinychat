import { useId, useState } from "react";
import { focusRing } from "../cardKit";
import type { LearnSetting } from "../ranker/useLearnSetting";

/** "Learn my order": the owner turns it on or off here, and it is saved at once, apart from "Apply feed". */
export function LearnOrderSwitch({ setting }: { setting: LearnSetting }) {
  const id = useId();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      await setting.set(!setting.on);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div data-learn-order="" className="border-t border-[var(--af-border-subtle)] pt-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p id={`${id}-label`} className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">Learn my order</p>
          <p id={`${id}-help`} className="text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
            Uses your chat allowance to read each new card once. What it learns stays in your space.{setting.on && " Your order changes once your own visits show it is better."}
          </p>
        </div>
        {/* A 44 px target on touch around the 44x24 track. `aria-disabled` keeps the focus here while it saves. */}
        <button type="button" role="switch" aria-checked={setting.on} aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} aria-disabled={saving}
          onClick={() => void toggle()} className={`-my-2.5 flex h-11 w-12 shrink-0 items-center justify-center rounded-full aria-disabled:opacity-60 ${focusRing}`}>
          <span aria-hidden className={`relative h-6 w-11 shrink-0 rounded-full transition-colors motion-reduce:transition-none ${setting.on ? "bg-[var(--af-accent)]" : "bg-[var(--af-ink-meta)]"}`}>
            <span className={`absolute top-1 size-4 rounded-full bg-[var(--af-bg-surface)] shadow-sm transition-[left] motion-reduce:transition-none ${setting.on ? "left-6" : "left-1"}`} />
          </span>
        </button>
      </div>
      {failed && <p role="alert" className="mt-1.5 text-[12.5px] font-medium text-[var(--af-status-warn-ink)]">Could not save that. Try again.</p>}
    </div>
  );
}
