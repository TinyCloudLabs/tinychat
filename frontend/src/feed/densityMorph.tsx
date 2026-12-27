// The card morph (Sam, 11-12): when a card opens in place or folds back to a row, its box grows or shrinks to its
// new size while its content crossfades. A row and an open card are different components, so the morph happens one
// level up, on the list item: the item animates its box (motion's `layout`), and the old content fades out while the
// new fades in. The technique follows the motion density demo (Aceternity's Expandable Card idea); the code is the
// app's own.
//
// Wiring, in short:
//   <MorphConfig>                                    one around every list of cards (and anything between them)
//     <ul>…<MorphItem key={key} contentKey={open ? "full" : "compact"} data-card-key={key}>…</MorphItem>…</ul>
//   </MorphConfig>
import { createContext, type FocusEventHandler, type PointerEventHandler, type ReactNode, type Ref, useContext, useRef } from "react";
import { AnimatePresence, LayoutGroup, LazyMotion, MotionConfig, type Transition, m, useIsPresent, useReducedMotion } from "motion/react";

import { cn } from "@/lib/utils";

/** One tween for every box in the morph. Kept crisp for native-speed touch feedback. */
const LAYOUT_TWEEN: Transition = { duration: 0.2, ease: [0.2, 0, 0, 1] };
/** With reduced motion, boxes jump straight to their new size. */
const INSTANT: Transition = { duration: 0 };
/**
 * The old content leaves fast, before the box has shrunk much, so a tall card never hangs over the cards below;
 * the new content arrives immediately as the box grows, without a blank pause after the tap.
 */
const FADE_IN: Transition = { duration: 0.14, delay: 0, ease: "easeOut" };
const FADE_OUT: Transition = { duration: 0.1, ease: "easeIn" };

/**
 * True for a render the owner did not cause (a live update landing while they read, TC-4739): boxes take their new
 * places at once, so nothing slides under the reader. Their own taps still morph.
 */
const QuietLayout = createContext(false);

/** motion's animation features (motionFeatures.ts), fetched once Home has rendered. */
const loadMotionFeatures = () => import("./motionFeatures").then((module) => module.default);

/**
 * Around the whole feed: its `m` components render at once and start animating when motion's features arrive, so
 * that code is not in the entry chunk the app boots from (TC-2882).
 */
export function MotionFeatures({ children }: { children: ReactNode }) {
  return <LazyMotion features={loadMotionFeatures}>{children}</LazyMotion>;
}

/**
 * Wrap every list of cards in one of these (one wrapper around all of them, not one per list).
 * - `LayoutGroup`: when any card changes, every card in the group measures itself, so cards in other lists and
 *   further down slide to their new places instead of jumping.
 * - `MotionConfig reducedMotion="user"`: with the system's reduce-motion setting on, boxes jump and only fades
 *   remain. MorphItem already does this on its own; this covers anything else animated inside the lists.
 * - `quiet`: this render came from a background update, not the owner, so boxes move without a slide.
 */
export function MorphConfig({ children, quiet = false }: { children: ReactNode; quiet?: boolean }) {
  return <MotionConfig reducedMotion="user"><QuietLayout.Provider value={quiet}><LayoutGroup>{children}</LayoutGroup></QuietLayout.Provider></MotionConfig>;
}

export type MorphItemProps = {
  /** Which version of the card is showing ("compact", "full", "post"). A new key crossfades old content into new. */
  contentKey: string;
  /**
   * False in Expanded, where cards stay open and need no layout projection or crossfade. Once an item has morphed it
   * keeps doing so: changing back would rebuild its content, and with it a comment being written.
   */
  morph?: boolean;
  children: ReactNode;
  className?: string;
  /** Out of sight but still mounted (a card whose answer waits out its undo window). */
  hidden?: boolean;
  onPointerDownCapture?: PointerEventHandler<HTMLLIElement>;
  onFocusCapture?: FocusEventHandler<HTMLLIElement>;
} & {
  /** `data-*` attributes reach the `<li>` (the feed finds cards by `data-card-key`). */
  [attribute: `data-${string}`]: string | number | boolean | undefined;
};

/**
 * A card in the list, as an `<li>` that morphs. When its size changes (its content changed, or cards around it
 * did), the item animates from its old box to its new one. When `contentKey` changes, the old content is lifted
 * out of the layout and fades while the new content fades in, each drawn at its true size: the box's scale is
 * undone for the content, so text is never stretched. While the box moves it clips what spills out of it (the
 * old content, an open card still growing); the rest of the time it does not, so focus rings stay whole.
 */
export function MorphItem({ morph = true, contentKey, children, className, ...attributes }: MorphItemProps) {
  const morphs = useRef(morph);
  if (morph) morphs.current = true;
  if (!morphs.current) return <li {...attributes} className={cn("relative", className)}>{children}</li>;
  return <AnimatedMorphItem contentKey={contentKey} className={className} {...attributes}>{children}</AnimatedMorphItem>;
}

function AnimatedMorphItem({ contentKey, children, className, ...attributes }: Omit<MorphItemProps, "morph">) {
  const reduce = useReducedMotion();
  const quiet = useContext(QuietLayout);
  const ref = useRef<HTMLLIElement>(null);
  return <m.li ref={ref} {...attributes} layout transition={{ layout: reduce || quiet ? INSTANT : LAYOUT_TWEEN }}
    onLayoutAnimationStart={() => ref.current?.setAttribute("data-morphing", "")}
    onLayoutAnimationComplete={() => ref.current?.removeAttribute("data-morphing")}
    // `relative`: the leaving content is positioned against the item while it fades.
    className={cn("relative data-[morphing]:overflow-clip", className)}>
    <AnimatePresence initial={false} mode="popLayout">
      <MorphContent key={contentKey} reduce={!!reduce} still={quiet}>{children}</MorphContent>
    </AnimatePresence>
  </m.li>;
}

/**
 * One version of a card's content. `layout="position"` makes it follow the item's box without being stretched by
 * it. Content on its way out takes no taps or focus and is hidden from screen readers (`inert`). With reduced
 * motion it leaves at once, so it never sits over the cards below; the new content still fades in.
 */
function MorphContent({ children, reduce, still, ref }: { children: ReactNode; reduce: boolean; still: boolean; ref?: Ref<HTMLDivElement> }) {
  const present = useIsPresent();
  return <m.div ref={ref} layout="position" inert={!present}
    transition={{ layout: reduce || still ? INSTANT : LAYOUT_TWEEN }}
    initial={{ opacity: 0 }} animate={{ opacity: 1, transition: FADE_IN }} exit={{ opacity: 0, transition: reduce ? INSTANT : FADE_OUT }}>
    {children}
  </m.div>;
}
