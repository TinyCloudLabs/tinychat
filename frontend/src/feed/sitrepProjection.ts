import { createSitrepProjectionIndex, emptySitrepOwnerData, mergeSitrepStates, ownerAnswerLookup, parseSitrepCardPayload, projectSitrepCard, waitingReport, type BoardRecord, type SitrepOwnerData, type SitrepProjection, type WaitingItem } from "@tinyboilerplate/core/feed/sitrep";
import { isCourierPublisher } from "./feedData";
import { combineOwnerData } from "./sitrepOwnerStore";
import { homeFeedKey } from "./feedIdentity";
import type { HomeFeedEntry } from "./feedStoreTypes";

export interface TypedCardContext { record: BoardRecord; records: BoardRecord[]; entries: HomeFeedEntry[]; owner: SitrepOwnerData; projection: SitrepProjection; waiting?: WaitingItem }

/**
 * Only registered-source identity or a validated frozen owner archive joins records. With `only`, just the group that
 * holds that entry is projected: its context is exactly what the full call gives it, without projecting every other
 * group (the Feed asks for one card's context this way).
 */
export function typedContexts(entries: readonly HomeFeedEntry[], fallback: SitrepOwnerData | undefined, now: number, only?: HomeFeedEntry): (entry: HomeFeedEntry) => TypedCardContext | undefined {
  const parsed = new Map<string, { entry: HomeFeedEntry; record: BoardRecord }>();
  for (const entry of entries) {
    const payload = parseSitrepCardPayload(entry.state.card.payload?.sitrep, { courier: isCourierPublisher(entry.source) });
    if (payload && payload.record.kind === entry.state.card.kind) parsed.set(homeFeedKey(entry), { entry, record: payload.record });
  }
  const all = [...parsed.values()];
  const groups = new Map<string, typeof all>();
  for (const value of all) {
    const key = JSON.stringify([value.entry.source.sourceId, value.entry.modelScope]);
    const subjects = groups.get(key) ?? [];
    subjects.push(value); groups.set(key, subjects);
  }
  const singleSource = new Set(all.map((value) => value.entry.source.sourceId)).size === 1;
  const cache = new Map<string, TypedCardContext>();
  for (const subjects of groups.values()) {
    const subject = subjects[0]; if (!subject) continue;
    if (only && !subjects.some((value) => value.entry === only)) continue;
    const values = all.filter(({ entry }) => entry.source.sourceId === subject.entry.source.sourceId || (subject.entry.modelScope !== undefined && entry.modelScope === subject.entry.modelScope));
    const members = values.map((value) => value.entry);
    const refs = new Map<string, number>();
    for (const { record } of values) { const ref = `${record.kind}:${record.id}`; refs.set(ref, (refs.get(ref) ?? 0) + 1); }
    const uniqueValues = values.filter(({ record }) => refs.get(`${record.kind}:${record.id}`) === 1);
    const records = uniqueValues.map(({ record }) => record);
    const supplied = members.flatMap((entry) => entry.owner ? [entry.owner] : []);
    const scopeOwner = supplied.length ? combineOwnerData(supplied) : singleSource ? fallback ?? emptySitrepOwnerData() : emptySitrepOwnerData();
    // An information-only ask cannot conceal another card's human request.
    const relationRecords = uniqueValues
      .filter(({ entry, record }) => (record.kind !== "ask" && record.kind !== "approval") || entry.state.card.needsResponse)
      .map(({ record }) => record);
    const scopeMergedStates = scopeOwner.states.length ? mergeSitrepStates(scopeOwner.states, "provided") : [];
    const scopeMergedOwner: SitrepOwnerData = scopeMergedStates === scopeOwner.states
      ? scopeOwner
      : { ...scopeOwner, states: scopeMergedStates };
    const scopeLookup = ownerAnswerLookup(scopeMergedOwner);
    const report = waitingReport({ records: relationRecords, answers: [], states: scopeMergedStates }, now, scopeLookup);
    const waiting = new Map(report.waiting.map((item) => [`${item.kind}:${item.record.id}`, item]));
    const scopeProjectionIndex = createSitrepProjectionIndex(relationRecords, scopeMergedOwner, now, {
      lookup: scopeLookup,
      waiting: report.waiting,
    });
    const scopeUniqueAnswers = scopeMergedOwner.answers.filter((answer) => refs.get(`${answer.card.kind}:${answer.card.id}`) === 1);
    const scopeUniqueStates = scopeMergedStates.filter((state) => refs.get(`${state.kind}:${state.id}`) === 1);
    const scopeAnswerCountByRef = new Map<string, number>();
    for (const answer of scopeUniqueAnswers) {
      const ref = `${answer.card.kind}:${answer.card.id}`;
      scopeAnswerCountByRef.set(ref, (scopeAnswerCountByRef.get(ref) ?? 0) + 1);
    }
    const suppliedStateOwnersByRef = new Map<string, number>();
    for (const ownerData of supplied) {
      const seenInOwner = new Set<string>();
      for (const state of ownerData.states) seenInOwner.add(`${state.kind}:${state.id}`);
      for (const ref of seenInOwner) suppliedStateOwnersByRef.set(ref, (suppliedStateOwnersByRef.get(ref) ?? 0) + 1);
    }
    for (const { entry, record } of subjects) {
      const ref = `${record.kind}:${record.id}`;
      const base = entry.owner ?? scopeOwner;
      const answers = scopeUniqueAnswers.length
        ? [...base.answers, ...scopeUniqueAnswers.filter((answer) => answer.card.kind !== record.kind || answer.card.id !== record.id)]
        : base.answers;
      let states: SitrepOwnerData["states"];
      if (!entry.owner) {
        states = scopeMergedStates;
      } else if (!scopeUniqueStates.length) {
        states = base.states.length > 1 ? mergeSitrepStates(base.states, "provided") : base.states;
      } else {
        const otherStates = scopeUniqueStates.filter((state) => state.kind !== record.kind || state.id !== record.id);
        if (!base.states.length) {
          states = otherStates;
        } else if (base.states.length === 1 && base.states[0]!.kind === record.kind && base.states[0]!.id === record.id) {
          states = [...base.states, ...otherStates];
        } else {
          states = mergeSitrepStates([...base.states, ...otherStates], "provided");
        }
      }
      const owner: SitrepOwnerData = {
        ...base,
        answers,
        states,
        groupPriority: entry.owner?.groupPriority,
      };
      // Reuse the group's precomputed index whenever `owner` agrees with `scopeMergedOwner` on all `relationRecords`.
      const canUseScopeIndex = refs.get(ref) === 1 && (!entry.owner || (
        (scopeAnswerCountByRef.get(ref) ?? 0) === entry.owner.answers.filter((a) => a.card.kind === record.kind && a.card.id === record.id).length
        && entry.owner.answers.every((a) => a.card.kind === record.kind && a.card.id === record.id)
        && (suppliedStateOwnersByRef.get(ref) ?? 0) <= (entry.owner.states.some((s) => s.kind === record.kind && s.id === record.id) ? 1 : 0)
        && entry.owner.states.every((s) => s.kind === record.kind && s.id === record.id)
      ));
      const projection = canUseScopeIndex
        ? projectSitrepCard(record, relationRecords, owner, now, scopeProjectionIndex)
        : projectSitrepCard(record, relationRecords, owner, now);
      if (!entry.state.card.needsResponse) { projection.request = false; projection.needsAction = false; if (projection.attention === "needs-action") projection.attention = "information"; }
      cache.set(homeFeedKey(entry), { record, records, entries: members, owner, projection, waiting: waiting.get(ref) });
    }
  }
  return (entry) => cache.get(homeFeedKey(entry));
}
