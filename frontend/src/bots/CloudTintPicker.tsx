import { CLOUD_TINT_OPTIONS, colourToCloudTint } from "./botCloudAppearance";
import type { ColourId } from "./botShapes";

interface CloudTintPickerProps {
  name: string;
  colour: ColourId;
  onChange: (colour: ColourId) => void;
  disabled: boolean;
}

export function CloudTintPicker({ name, colour, onChange, disabled }: CloudTintPickerProps) {
  const tint = colourToCloudTint(colour);
  return (
    <fieldset disabled={disabled} className="min-w-0">
      <legend className="mb-2 text-meta font-medium text-muted-foreground">Color</legend>
      <div className="grid grid-cols-3 gap-2">
        {CLOUD_TINT_OPTIONS.map((opt) => (
          <label
            key={opt.colour}
            className="relative flex min-h-11 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border border-border/70 bg-background/60 px-1 py-2 transition-colors hover:bg-surface-2 has-[:checked]:border-foreground/70 has-[:checked]:bg-surface-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring sm:flex-row"
          >
            <input
              type="radio"
              name={name}
              className="sr-only"
              checked={tint === opt.tint}
              aria-label={opt.label}
              onChange={() => onChange(opt.colour)}
            />
            <span
              aria-hidden
              className="size-4 shrink-0 rounded-full border border-black/30 dark:border-white/25"
              style={{ backgroundColor: opt.swatch }}
            />
            <span className="text-center text-xs font-medium">{opt.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
