// A voice note's suggested speaker names on its row (`metadata.speaker_name_suggestions`): the writes a naming run
// and a Dismiss make, and the Dismiss of a name suggested from the note's calendar link, which has a key of its
// own. A module of their own, loaded with the naming runner and the note page, so the entry chunk the web app boots
// from carries neither them nor the naming modules they name (TC-2882). Each statement runs on the space lane
// through voiceNoteRows.ts.
import { CALENDAR_LINK_KEY } from "@tinyboilerplate/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { cleanSpeakerName, SPEAKER_NAMES_KEY, SPEAKER_SUGGESTIONS_KEY, type SpeakerSuggestion } from "@/capture/library/speakerNames";
import { INVITEE_SUGGESTION_DISMISSED_KEY } from "@/lib/speakerNaming/inviteeSuggestion";
import { NAME_SUGGESTIONS_KEY, type NameSuggestions } from "@/lib/speakerNaming/nameSuggestions";
import { NAMING_BASES, VOICEPRINT_BASIS } from "@/lib/speakerNaming/parseNaming";
import { execute } from "./voiceNoteRows";

/**
 * A naming run's result on a voice note: `metadata.speaker_name_suggestions`, written whole (a merge patch would
 * keep the labels of an older run). An automatic run writes only where the stored value is not already of this
 * transcript revision, so two devices that both ran write once and a Dismiss made meanwhile stays. The menu's
 * "Suggest names" (`replace`) writes over whatever is stored: the user asked again.
 *
 * Agreed names are also auto-applied to `metadata.speaker_names` and marked in `metadata.speaker_suggestions`
 * (`source: "ai_transcript"` or `"voiceprint"`, so the UI displays them immediately with a "Suggested" badge and
 * full edit/reset support) ONLY for labels that do not already have a name in `metadata.speaker_names` — a name
 * the user typed or the call window already gave is never overwritten.
 *
 * `updated_at` moves, as for a rename: `writeRecordingTitle` writes the whole metadata back only where it has not
 * moved, and would otherwise erase a suggestion saved between its read and its write. The Library neither orders
 * by it nor shows it. False when nothing was written.
 */
export async function writeRowNameSuggestions(tcw: TinyCloudWeb, rowId: string, suggestions: NameSuggestions, replace: boolean,
  checkpoint: () => void = () => undefined): Promise<boolean> {
  const params: unknown[] = [JSON.stringify(suggestions)];
  let expr = `json_set(metadata, '$.${NAME_SUGGESTIONS_KEY}', json(?))`;
  for (const [label, suggested] of Object.entries(suggestions.names)) {
    const name = cleanSpeakerName(suggested.name);
    if (name === "" || name === label || label.includes('"') || label.includes("\\")) continue;
    const entry: SpeakerSuggestion = suggested.basis === VOICEPRINT_BASIS
      ? { name, source: "voiceprint", basis: VOICEPRINT_BASIS, at: suggestions.at }
      : { name, source: "ai_transcript", basis: NAMING_BASES.find((known) => known === suggested.basis) ?? "inferred", at: suggestions.at };
    const patch = JSON.stringify({
      [SPEAKER_NAMES_KEY]: { [label]: name },
      [SPEAKER_SUGGESTIONS_KEY]: { [label]: entry },
    });
    // Check the row's existing `speaker_names` before applying: never overwrite a user-typed or call-window name.
    const path = `$.${SPEAKER_NAMES_KEY}."${label}"`;
    expr = `json_patch(${expr}, CASE WHEN json_extract(metadata, ?) IS NULL THEN json(?) ELSE '{}' END)`;
    params.push(path, patch);
  }
  params.push(new Date().toISOString(), rowId, ...(replace ? [] : [suggestions.hash]));
  const changes = await execute(tcw,
    `UPDATE connector_meeting SET metadata = ${expr}, updated_at = ?
      WHERE id = ? AND source = 'exo-voice-note' AND json_valid(metadata)${replace ? "" : ` AND COALESCE(json_extract(metadata, '$.${NAME_SUGGESTIONS_KEY}.hash'), '') != ?`}`,
    params, checkpoint);
  return changes > 0;
}

/**
 * The labels whose suggestion the user dismissed (`metadata.speaker_name_suggestions.dismissed`), set only where the
 * stored suggestions are still those of the transcript revision the note showed (`hash`): after a new run the
 * labels are another transcript's, and a late Dismiss does nothing. False when nothing was written.
 */
export async function dismissRowNameSuggestions(tcw: TinyCloudWeb, rowId: string, hash: string, dismissed: readonly string[],
  checkpoint: () => void = () => undefined): Promise<boolean> {
  const changes = await execute(tcw,
    `UPDATE connector_meeting SET metadata = json_set(metadata, '$.${NAME_SUGGESTIONS_KEY}.dismissed', json(?)), updated_at = ?
      WHERE id = ? AND json_valid(metadata) AND json_extract(metadata, '$.${NAME_SUGGESTIONS_KEY}.hash') = ?`,
    [JSON.stringify(dismissed), new Date().toISOString(), rowId, hash], checkpoint);
  return changes > 0;
}

/**
 * The labels whose "Invited to this meeting" suggestion the user dismissed, with the event they were dismissed for
 * (`metadata.invitee_suggestion_dismissed`, written whole), set only where the note is still linked to that event:
 * linked to another one, a late Dismiss does nothing. Neither `calendar_link` nor `speaker_name_suggestions` nor
 * `speaker_names` is touched. `updated_at` moves, as for the writes above. False when nothing was written.
 */
export async function dismissRowInviteeSuggestion(tcw: TinyCloudWeb, rowId: string, eventId: string, labels: readonly string[],
  checkpoint: () => void = () => undefined): Promise<boolean> {
  const changes = await execute(tcw,
    `UPDATE connector_meeting SET metadata = json_set(metadata, '$.${INVITEE_SUGGESTION_DISMISSED_KEY}', json(?)), updated_at = ?
      WHERE id = ? AND json_valid(metadata) AND json_extract(metadata, '$.${CALENDAR_LINK_KEY}.event_id') = ?`,
    [JSON.stringify({ event_id: eventId, labels }), new Date().toISOString(), rowId, eventId], checkpoint);
  return changes > 0;
}
