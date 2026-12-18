import type { HomeFeedEntry } from "./feedStoreTypes";
import { isReplyOnlyRevision } from "./replyOnlyRevision";
import type { TypedCardContext } from "./sitrepProjection";

export type ArrivalKind = "new" | "updated";
export type ActiveSectionId = "needs" | "updates";
export type CommitKind = "reset" | "owner" | "live";

/** Sentinel passed as `anchorSlotId` when the reader has scrolled below all active sections. */
export const BELOW_ACTIVE_ANCHOR = "__BELOW_ACTIVE__";

export interface SessionCardSlot {
  kind: "card";
  slotId: string;
  lineage: string;
  cardKey: string;
  section: ActiveSectionId;
  entry: HomeFeedEntry;
  badge?: ArrivalKind;
  frozen?: boolean;
  signature: string;
}

export interface SessionGroupSlot {
  kind: "group";
  slotId: string;
  name: string;
  section: ActiveSectionId;
  items: SessionCardSlot[];
}

export type SessionRow = SessionCardSlot | SessionGroupSlot;

export type InputRow =
  | { kind: "card"; item: HomeFeedEntry }
  | { kind: "group"; name: string; items: HomeFeedEntry[] };

export interface SessionOrderState {
  initialized: boolean;
  resetKey?: string;
  sectionOrder: readonly ActiveSectionId[];
  sections: Readonly<Record<ActiveSectionId, readonly SessionRow[]>>;
  knownSignatures: ReadonlyMap<string, string>;
  knownCardIds?: ReadonlySet<string>;
  knownCardKeys?: ReadonlySet<string>;
  updateSeq: number;
}

export const EMPTY_SESSION_ORDER: SessionOrderState = {
  initialized: false,
  sectionOrder: ["needs", "updates"],
  sections: { needs: [], updates: [] },
  knownSignatures: new Map(),
  updateSeq: 0,
};

export interface ReconcileSessionInput {
  mode: CommitKind;
  resetKey?: string;
  baseSectionOrder: readonly ActiveSectionId[];
  baseRows: Readonly<Record<ActiveSectionId, readonly InputRow[]>>;
  allCurrentEntries: readonly HomeFeedEntry[];
  pendingAndHistoryEntries: readonly HomeFeedEntry[];
  anchorSlotId: string | null;
  ownerActedLineages?: ReadonlySet<string>;
  waitingLineages?: ReadonlySet<string>;
  openInDrawerLineages?: ReadonlySet<string>;
  decideMode?: boolean;
  lineageOf: (entry: HomeFeedEntry) => string;
  keyOf: (entry: HomeFeedEntry) => string;
  signatureOf: (entry: HomeFeedEntry) => string;
  isDecision: (entry: HomeFeedEntry) => boolean;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Computes a stable content signature for an entry that changes only on genuine
 * agent/publisher updates (revisions, body/title/payload edits, agent comment replies,
 * sitrep record/thread updates, or failed handling) and never on owner actions, view
 * state (`seenAt`, snoozes), or silent handling acknowledgements/successes.
 */
export function cardContentSignature(entry: HomeFeedEntry, context?: TypedCardContext): string {
  const { card, outcome } = entry.state;
    const officerThreads = context
      ? context.owner.threads
          .filter((item) => item.kind === context.record.kind && item.id === context.record.id && item.side === "officer")
          .map((item) => `${item.at}:${item.text}`)
      : [];
  const failedOutcome = outcome?.phase === "failed" ? outcome : null;
  return canonicalJson({
    revision: card.revision,
    issuanceId: card.issuanceId,
    kind: card.kind,
    needsResponse: card.needsResponse,
    title: card.title,
    body: card.body,
    payload: card.payload ?? null,
    officerThreads,
    failedOutcome,
  });
}

function groupSlotId(name: string): string {
  return `group:${name}`;
}

function buildCardSlot(
  entry: HomeFeedEntry,
  section: ActiveSectionId,
  slotId: string,
  input: Pick<ReconcileSessionInput, "lineageOf" | "keyOf" | "signatureOf">,
  badge?: ArrivalKind,
  frozen?: boolean,
): SessionCardSlot {
  return {
    kind: "card",
    slotId,
    lineage: input.lineageOf(entry),
    cardKey: input.keyOf(entry),
    section,
    entry,
    ...(badge ? { badge } : {}),
    ...(frozen ? { frozen: true } : {}),
    signature: input.signatureOf(entry),
  };
}

const cardIdOf = (entry: HomeFeedEntry): string =>
  `${entry.source.sourceId}\0${entry.state.card.cardId}`;

function buildKnownSignatures(
  allCurrentEntries: readonly HomeFeedEntry[],
  activeEntries: ReadonlyMap<string, { entry: HomeFeedEntry; sig: string }>,
  input: Pick<ReconcileSessionInput, "lineageOf" | "signatureOf">,
  previous?: ReadonlyMap<string, string>,
): Map<string, string> {
  const next = new Map(previous);
  for (const entry of allCurrentEntries) {
    const lineage = input.lineageOf(entry);
    next.set(lineage, input.signatureOf(entry));
  }
  for (const [lineage, active] of activeEntries) {
    next.set(lineage, active.sig);
  }
  return next;
}

function buildKnownCardSets(
  allCurrentEntries: readonly HomeFeedEntry[],
  activeEntries: ReadonlyMap<string, { entry: HomeFeedEntry; sig: string }>,
  input: Pick<ReconcileSessionInput, "keyOf">,
  prevIds?: ReadonlySet<string>,
  prevKeys?: ReadonlySet<string>,
): { knownCardIds: Set<string>; knownCardKeys: Set<string> } {
  const knownCardIds = new Set(prevIds);
  const knownCardKeys = new Set(prevKeys);
  for (const entry of allCurrentEntries) {
    knownCardIds.add(cardIdOf(entry));
    knownCardKeys.add(input.keyOf(entry));
  }
  for (const active of activeEntries.values()) {
    knownCardIds.add(cardIdOf(active.entry));
    knownCardKeys.add(input.keyOf(active.entry));
  }
  return { knownCardIds, knownCardKeys };
}

function findRowIndex(rows: readonly SessionRow[], slotId: string): number {
  return rows.findIndex((row) =>
    row.slotId === slotId || (row.kind === "group" && row.items.some((item) => item.slotId === slotId)),
  );
}

/**
 * Reconciles the Feed's active sections using frozen session ordering:
 * - On `"reset"` (initial open, Refresh button, sort/filter/mode switch), locks a fresh canonical sort order.
 * - On `"live"` or `"owner"` updates, cards at or above the reader's current slot never move or reorder.
 * - New arrivals and updated cards (including agent updates on cards in Pending/History) are placed at `next + 1`
 *   with `"new"` or `"updated"` badges, keeping everything at or above the reader steady until Refresh.
 */
export function reconcileSession(prev: SessionOrderState, input: ReconcileSessionInput): SessionOrderState {
  const activeByLineage = new Map<string, { entry: HomeFeedEntry; section: ActiveSectionId; sig: string }>();
  for (const sec of input.baseSectionOrder) {
    for (const row of input.baseRows[sec]) {
      const items = row.kind === "card" ? [row.item] : row.items;
      for (const item of items) {
        const lineage = input.lineageOf(item);
        if (!activeByLineage.has(lineage)) {
          activeByLineage.set(lineage, { entry: item, section: sec, sig: input.signatureOf(item) });
        }
      }
    }
  }

  const resetChanged = input.resetKey !== undefined && prev.resetKey !== input.resetKey;
  if (input.mode === "reset" || !prev.initialized || resetChanged) {
    const sections: Record<ActiveSectionId, SessionRow[]> = { needs: [], updates: [] };
    for (const sec of input.baseSectionOrder) {
      for (const row of input.baseRows[sec]) {
        if (row.kind === "card") {
          sections[sec].push(buildCardSlot(row.item, sec, input.lineageOf(row.item), input));
        } else {
          sections[sec].push({
            kind: "group",
            slotId: groupSlotId(row.name),
            name: row.name,
            section: sec,
            items: row.items.map((item) => buildCardSlot(item, sec, input.lineageOf(item), input)),
          });
        }
      }
    }
    return {
      initialized: true,
      ...(input.resetKey !== undefined ? { resetKey: input.resetKey } : {}),
      sectionOrder: [...input.baseSectionOrder],
      sections,
      knownSignatures: buildKnownSignatures(input.allCurrentEntries, activeByLineage, input),
      ...buildKnownCardSets(input.allCurrentEntries, activeByLineage, input),
      updateSeq: prev.updateSeq,
    };
  }

  const sectionOrder = [...prev.sectionOrder];
  const ownerActed = input.ownerActedLineages ?? new Set<string>();
  const waiting = input.waitingLineages ?? new Set<string>();
  const openInDrawer = input.openInDrawerLineages ?? new Set<string>();

  // Locate the reader's current anchor slot across active sections.
  let anchorPos: { section: ActiveSectionId; index: number } | null = null;
  if (input.anchorSlotId === BELOW_ACTIVE_ANCHOR) {
    for (let i = sectionOrder.length - 1; i >= 0; i--) {
      const sec = sectionOrder[i]!;
      const len = prev.sections[sec].length;
      if (len > 0) {
        anchorPos = { section: sec, index: len - 1 };
        break;
      }
    }
  } else if (input.anchorSlotId !== null) {
    for (const sec of sectionOrder) {
      const idx = findRowIndex(prev.sections[sec], input.anchorSlotId);
      if (idx >= 0) {
        anchorPos = { section: sec, index: idx };
        break;
      }
    }
  }
  if (!anchorPos) {
    for (const sec of sectionOrder) {
      if (prev.sections[sec].length > 0) {
        anchorPos = { section: sec, index: 0 };
        break;
      }
    }
  }

  const secRank = (sec: ActiveSectionId) => sectionOrder.indexOf(sec);
  const isStrictlyAboveAnchor = (sec: ActiveSectionId, idx: number): boolean => {
    if (!anchorPos) return false;
    const rank = secRank(sec);
    const anchorRank = secRank(anchorPos.section);
    return rank < anchorRank || (rank === anchorRank && idx < anchorPos.index);
  };
  const isAtAnchor = (sec: ActiveSectionId, idx: number): boolean => {
    if (!anchorPos) return false;
    return sec === anchorPos.section && idx === anchorPos.index;
  };
  const isImmediateNext = (sec: ActiveSectionId, idx: number): boolean => {
    if (!anchorPos) return false;
    return sec === anchorPos.section && idx === anchorPos.index + 1;
  };

  // Track which lineages currently exist in prev active sections and which have a non-frozen slot.
  const prevActiveLineages = new Set<string>();
  const hasNonFrozenSlot = new Set<string>();
  for (const sec of sectionOrder) {
    for (const row of prev.sections[sec]) {
      const cards = row.kind === "card" ? [row] : row.items;
      for (const card of cards) {
        prevActiveLineages.add(card.lineage);
        if (!card.frozen) hasNonFrozenSlot.add(card.lineage);
      }
    }
  }

  // Latest entries for cards currently in Pending or History that received an agent update.
  const nonActiveUpdated = new Map<string, { entry: HomeFeedEntry; sig: string; targetSection: ActiveSectionId }>();
  for (const entry of input.pendingAndHistoryEntries) {
    const lineage = input.lineageOf(entry);
    if (activeByLineage.has(lineage)) continue;
    const prevSig = prev.knownSignatures.get(lineage);
    const nextSig = input.signatureOf(entry);
    if (prevSig === undefined) {
      const knownCardEdit =
        (prev.knownCardIds?.has(cardIdOf(entry)) ?? false)
        && !(prev.knownCardKeys?.has(input.keyOf(entry)) ?? false);
      if (!knownCardEdit) continue; // Historical backfill: brand-new card never seen in session, stays quiet.
    } else if (nextSig === prevSig) {
      continue;
    }
    if (ownerActed.has(lineage) || openInDrawer.has(lineage)) continue;
    const targetSection: ActiveSectionId = input.isDecision(entry) ? "needs" : "updates";
    nonActiveUpdated.set(lineage, { entry, sig: nextSig, targetSection });
  }

  interface PendingInsertion {
    lineage: string;
    entry: HomeFeedEntry;
    sig: string;
    badge?: ArrivalKind;
    canonicalSection: ActiveSectionId;
    ownerRestored?: boolean;
  }

  const insertions: PendingInsertion[] = [];
  const insertionSeen = new Set<string>();
  const queueInsertion = (item: PendingInsertion) => {
    if (insertionSeen.has(item.lineage)) return;
    insertionSeen.add(item.lineage);
    insertions.push(item);
  };

  // 1. Brand-new arrivals and entries returning to the active stream.
  for (const sec of sectionOrder) {
    for (const row of input.baseRows[sec]) {
      const items = row.kind === "card" ? [row.item] : row.items;
      for (const item of items) {
        const lineage = input.lineageOf(item);
        const sig = activeByLineage.get(lineage)!.sig;
        const prevSig = prev.knownSignatures.get(lineage);
        if (prevActiveLineages.has(lineage)) continue;
        if (prevSig === undefined) {
          const isOwnerRestored = input.mode === "owner" && ownerActed.has(lineage);
          const isCardUpdate =
            (prev.knownCardIds?.has(cardIdOf(item)) ?? false)
            && !(prev.knownCardKeys?.has(input.keyOf(item)) ?? false);
          queueInsertion({
            lineage,
            entry: item,
            sig,
            ...(isOwnerRestored ? { ownerRestored: true } : { badge: isCardUpdate ? "updated" : "new" }),
            canonicalSection: sec,
          });
        } else {
          const isOwnerRestored = input.mode === "owner" && ownerActed.has(lineage);
          queueInsertion({
            lineage,
            entry: item,
            sig,
            ...(isOwnerRestored ? { ownerRestored: true } : { badge: sig !== prevSig ? "updated" : "new" }),
            canonicalSection: sec,
          });
        }
      }
    }
  }

  // 2. Updates on cards currently in Pending or History (not open in front of the owner in those drawers).
  for (const [lineage, updated] of nonActiveUpdated) {
    if (prevActiveLineages.has(lineage)) continue;
    queueInsertion({
      lineage,
      entry: updated.entry,
      sig: updated.sig,
      badge: "updated",
      canonicalSection: updated.targetSection,
    });
  }

  // 3. Walk existing rows in prev.sections, freezing anything at or above anchor.
  const nextSections: Record<ActiveSectionId, SessionRow[]> = { needs: [], updates: [] };
  let updateSeq = prev.updateSeq;

  const reconcileSlot = (
    slot: SessionCardSlot,
    strictlyAbove: boolean,
    atAnchor: boolean,
    immediateNext: boolean,
  ): SessionCardSlot | null => {
    const atOrAbove = strictlyAbove || atAnchor;
    const active = activeByLineage.get(slot.lineage);
    const nonActiveUpd = nonActiveUpdated.get(slot.lineage);
    const isOwnerActed = input.mode === "owner" && ownerActed.has(slot.lineage);
    const isWaiting = waiting.has(slot.lineage);

    // A frozen pre-update copy that already has a live non-frozen slot for its lineage stays untouched.
    if (slot.frozen && hasNonFrozenSlot.has(slot.lineage)) {
      if (isOwnerActed && !active) {
        return atOrAbove ? slot : null;
      }
      return slot;
    }

    if (isOwnerActed) {
      if (!active) {
        // Owner answered/dropped/acknowledged/snoozed this card out of active sections.
        return null;
      }
      // Owner commented/rated on this active card: update in place with no "updated" badge.
      return buildCardSlot(active.entry, slot.section, slot.slotId, input, slot.badge, false);
    }

    // Card waiting out its 5 s undo window stays mounted and hidden in its slot; reply-only revisions swap in place.
    if (isWaiting) {
      if (active && active.sig !== slot.signature && isReplyOnlyRevision(slot.entry, active.entry)) {
        return buildCardSlot(active.entry, slot.section, slot.slotId, input, slot.badge, slot.frozen);
      }
      return slot;
    }

    const updatedCandidate =
      active && active.sig !== slot.signature
        ? { entry: active.entry, sig: active.sig, canonicalSection: active.section }
        : !active && nonActiveUpd
          ? { entry: nonActiveUpd.entry, sig: nonActiveUpd.sig, canonicalSection: nonActiveUpd.targetSection }
          : null;

    if (updatedCandidate) {
      if (strictlyAbove) {
        // Keep the existing slot frozen above the reader and spawn the updated card at next + 1.
        queueInsertion({
          lineage: slot.lineage,
          entry: updatedCandidate.entry,
          sig: updatedCandidate.sig,
          badge: "updated",
          canonicalSection: updatedCandidate.canonicalSection,
        });
        return slot.frozen ? slot : { ...slot, frozen: true };
      }
      if (atAnchor) {
        if (isReplyOnlyRevision(slot.entry, updatedCandidate.entry)) {
          // Reply-only updates on the card the reader is focused on swap in place with zero draft/scroll loss.
          return buildCardSlot(updatedCandidate.entry, slot.section, slot.slotId, input, slot.badge, false);
        }
        // Substantive edits/refreshes on the anchor card freeze it and spawn the updated version at next + 1.
        queueInsertion({
          lineage: slot.lineage,
          entry: updatedCandidate.entry,
          sig: updatedCandidate.sig,
          badge: "updated",
          canonicalSection: updatedCandidate.canonicalSection,
        });
        return slot.frozen ? slot : { ...slot, frozen: true };
      }
      if (immediateNext) {
        // Card at `next` updates in place with the `Updated` badge.
        return buildCardSlot(updatedCandidate.entry, slot.section, slot.slotId, input, "updated", false);
      }
      // Card strictly below `next` moves up to `next + 1` with the `Updated` badge.
      queueInsertion({
        lineage: slot.lineage,
        entry: updatedCandidate.entry,
        sig: updatedCandidate.sig,
        badge: "updated",
        canonicalSection: updatedCandidate.canonicalSection,
      });
      return null;
    }

    // No content update on this slot.
    if (atOrAbove) {
      if (!active) {
        if (slot.badge === "updated" && openInDrawer.has(slot.lineage)) return null;
        // Card above/at reader vanished in background (expired/agent-closed): keep frozen slot so nothing shifts up.
        return slot.frozen ? slot : { ...slot, frozen: true };
      }
      // Refresh entry object only when cardKey is identical and layout height is untouched (e.g. seenAt update).
      if (input.keyOf(active.entry) === slot.cardKey && !slot.frozen) {
        return { ...slot, entry: active.entry };
      }
      if (slot.frozen && !hasNonFrozenSlot.has(slot.lineage) && active.sig === slot.signature) {
        return { ...slot, entry: active.entry, frozen: false };
      }
      return slot;
    }

    // Below anchor, unchanged content:
    if (active) {
      return { ...slot, entry: active.entry, cardKey: input.keyOf(active.entry), signature: active.sig };
    }
    // Keep non-active updated badge cards visible below anchor until Refresh, owner action, or drawer open.
    if (slot.badge === "updated" && !ownerActed.has(slot.lineage) && !openInDrawer.has(slot.lineage)) {
      return slot;
    }
    return null;
  };

  for (const sec of sectionOrder) {
    const rows = prev.sections[sec];
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx]!;
      const strictlyAbove = isStrictlyAboveAnchor(sec, idx);
      const atAnchor = isAtAnchor(sec, idx);
      const immediateNext = isImmediateNext(sec, idx);
      if (row.kind === "card") {
        const nextSlot = reconcileSlot(row, strictlyAbove, atAnchor, immediateNext);
        if (nextSlot) nextSections[sec].push(nextSlot);
      } else {
        const nextItems: SessionCardSlot[] = [];
        for (const item of row.items) {
          const nextItem = reconcileSlot(item, strictlyAbove || atAnchor, false, false);
          if (nextItem) nextItems.push(nextItem);
        }
        if (nextItems.length > 0) {
          nextSections[sec].push({ ...row, items: nextItems });
        }
      }
    }
  }

  // Count how many slots currently exist per lineage (so spawned update cards get unique slotIds).
  const activeLineagesAfterWalk = new Set<string>();
  for (const sec of sectionOrder) {
    for (const row of nextSections[sec]) {
      const cards = row.kind === "card" ? [row] : row.items;
      for (const card of cards) activeLineagesAfterWalk.add(card.lineage);
    }
  }

  const createInsertedSlot = (item: PendingInsertion, section: ActiveSectionId): SessionCardSlot => {
    const needsUniqueSlot = activeLineagesAfterWalk.has(item.lineage);
    const slotId = needsUniqueSlot ? `${item.lineage}::update::${++updateSeq}` : item.lineage;
    activeLineagesAfterWalk.add(item.lineage);
    return buildCardSlot(item.entry, section, slotId, input, item.badge, false);
  };

  if (insertions.length > 0) {
    if (!anchorPos) {
      // No active cards existed yet: place into canonical section.
      for (const item of insertions) {
        nextSections[item.canonicalSection].push(createInsertedSlot(item, item.canonicalSection));
      }
    } else {
      // Split owner-restored items (which belong in their canonical section) vs live arrivals/updates (`next + 1`).
      const liveBatch: PendingInsertion[] = [];
      for (const item of insertions) {
        if (item.ownerRestored) {
          nextSections[item.canonicalSection].push(createInsertedSlot(item, item.canonicalSection));
        } else {
          liveBatch.push(item);
        }
      }

      if (liveBatch.length > 0) {
        const anchorAnchorId = input.anchorSlotId && input.anchorSlotId !== BELOW_ACTIVE_ANCHOR ? input.anchorSlotId : null;
        const anchorSec = anchorPos.section;
        let anchorIdxNow = anchorAnchorId ? findRowIndex(nextSections[anchorSec], anchorAnchorId) : -1;
        if (anchorIdxNow < 0) {
          anchorIdxNow = Math.min(anchorPos.index, nextSections[anchorSec].length - 1);
        }

        // In Decide mode, non-decision items cannot enter the `needs` list; place them at top of `updates` (below `needs`).
        const anchorSectionItems: PendingInsertion[] = [];
        const updatesTopItems: PendingInsertion[] = [];
        for (const item of liveBatch) {
          if (input.decideMode && anchorSec === "needs" && !input.isDecision(item.entry)) {
            updatesTopItems.push(item);
          } else {
            anchorSectionItems.push(item);
          }
        }

        if (anchorSectionItems.length > 0) {
          const insertIdx = anchorIdxNow < 0
            ? nextSections[anchorSec].length
            : Math.min(anchorIdxNow + 2, nextSections[anchorSec].length);
          const built = anchorSectionItems.map((item) => createInsertedSlot(item, anchorSec));
          nextSections[anchorSec].splice(insertIdx, 0, ...built);
        }
        if (updatesTopItems.length > 0) {
          const built = updatesTopItems.map((item) => createInsertedSlot(item, "updates"));
          nextSections.updates.unshift(...built);
        }
      }
    }
  }

  return {
    initialized: true,
    ...(input.resetKey !== undefined ? { resetKey: input.resetKey } : {}),
    sectionOrder,
    sections: nextSections,
    knownSignatures: buildKnownSignatures(input.allCurrentEntries, activeByLineage, input, prev.knownSignatures),
    ...buildKnownCardSets(input.allCurrentEntries, activeByLineage, input, prev.knownCardIds, prev.knownCardKeys),
    updateSeq,
  };
}
