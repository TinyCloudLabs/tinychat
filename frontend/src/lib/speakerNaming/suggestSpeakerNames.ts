// The "Suggest speaker names" setting, synced through the settings table. On by default: a transcribed voice note
// gets a naming run on its own. Off: only the note menu's "Suggest names" starts one.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { getSetting, setSetting } from "@/lib/threadStore";

export const SUGGEST_SPEAKER_NAMES_KEY = "suggest-speaker-names";

// The local matcher must never fetch a setting on opening a note. Observe the existing foreground
// settings read and Settings edits. Unknown (including a failed read) is not automatic permission.
const preferences = new WeakMap<TinyCloudWeb, { enabled: boolean | null; writing: boolean }>();
const listeners = new Set<() => void>();
export function subscribeNamingPreference(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function localNamingPreference(tcw: TinyCloudWeb | null) {
  return tcw ? preferences.get(tcw)?.enabled ?? null : null;
}
function publish(tcw: TinyCloudWeb, enabled: boolean | null, writing = false) {
  preferences.set(tcw, { enabled, writing });
  for (const listener of listeners) listener();
}

/** A read started before an edit cannot undo it. */
export function beginNamingPreferenceRead(tcw: TinyCloudWeb) {
  const previous = preferences.get(tcw);
  return (value: string | null | undefined) => {
    if (!previous?.writing && preferences.get(tcw) === previous)
      publish(tcw, value === undefined ? null : value === null || value === "true");
  };
}

/** True unless the user turned it off. An unset key means on. Throws when the setting cannot be read. */
export async function readSuggestSpeakerNames(tcw: TinyCloudWeb): Promise<boolean> {
  const settle = beginNamingPreferenceRead(tcw);
  const value = await getSetting(tcw, SUGGEST_SPEAKER_NAMES_KEY);
  settle(value);
  return value !== "false";
}

export async function writeSuggestSpeakerNames(tcw: TinyCloudWeb, enabled: boolean): Promise<void> {
  const previous = localNamingPreference(tcw);
  publish(tcw, false, true);
  try {
    await setSetting(tcw, SUGGEST_SPEAKER_NAMES_KEY, enabled ? "true" : "false");
    publish(tcw, enabled);
  } catch (error) {
    publish(tcw, previous);
    throw error;
  }
}
