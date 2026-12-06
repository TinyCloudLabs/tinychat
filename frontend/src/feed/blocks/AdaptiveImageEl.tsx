import { useMemo, useState } from "react";
import { IMAGE_PROMPT_COPY, imageUrlVerdict } from "@/lib/imageUrlFilter";
import type { AdaptiveImage } from "../adaptive/types";
import { focusRing } from "../cardKit";

/**
 * Privacy-respecting image renderer for Adaptive Card Blocks:
 * - Local `/...` assets and `imageUrlVerdict === "load"` URLs render immediately.
 * - `imageUrlVerdict === "ask"` URLs render a quiet one-tap consent gate matching TinyCloud One's image policy.
 * - Load failures call `onFallback` (or show a quiet alt placeholder) so cards never show broken icons.
 */
export function AdaptiveImageEl({
  image,
  className = "size-full object-cover",
  onFailed,
}: {
  image: AdaptiveImage;
  className?: string;
  onFailed?: () => void;
}) {
  const verdict = useMemo(() => {
    if (image.url.startsWith("/") && !image.url.startsWith("//")) return { kind: "load" as const };
    return imageUrlVerdict(image.url);
  }, [image.url]);

  const [approved, setApproved] = useState(false);
  const [failed, setFailed] = useState(false);

  if (verdict.kind === "block" || failed) return null;

  if (verdict.kind === "ask" && !approved) {
    return (
      <div className="flex size-full flex-col items-center justify-center gap-2 bg-[var(--af-bg-surface)] p-4 text-center">
        <p className="text-[13px] font-medium text-[var(--af-ink-primary)]">
          {IMAGE_PROMPT_COPY.title(verdict.host)}
        </p>
        {image.alt && (
          <p className="max-w-[34ch] text-[12px] text-[var(--af-ink-meta)]">{image.alt}</p>
        )}
        <button
          type="button"
          onClick={() => setApproved(true)}
          className={`af-chip mt-1 ${focusRing}`}
        >
          {IMAGE_PROMPT_COPY.load}
        </button>
      </div>
    );
  }

  const fitClass = image.fit === "contain" ? "object-contain" : "object-cover";
  return (
    <img
      src={image.url}
      alt={image.alt}
      loading="lazy"
      decoding="async"
      className={`${className} ${fitClass}`}
      onError={() => {
        setFailed(true);
        onFailed?.();
      }}
    />
  );
}
