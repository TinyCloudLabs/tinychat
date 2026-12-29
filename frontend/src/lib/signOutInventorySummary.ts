import { useSyncExternalStore } from "react";

// Keep the dialog's summary independent of the lazy device check.
export const SIGN_OUT_CHECK_SLOW = "This is taking longer than usual. You can wait or stay signed in.";

export interface SignOutUnsentInventory {
  feedAnswers: number;
  sendableFeedAnswers?: number;
  postDrafts: number;
  voiceRecordings: number;
  voiceRecordingIds?: readonly string[];
  heldTranscripts: number;
  total: number;
  indeterminate?: boolean;
}

export function recordingReviewInventory(
  review: { ids?: readonly string[]; inventory?: SignOutUnsentInventory | null },
): SignOutUnsentInventory {
  const { feedAnswers = 0, sendableFeedAnswers = 0, postDrafts = 0, heldTranscripts = 0, indeterminate } = review.inventory ?? {};
  const voiceRecordings = review.ids?.length ?? review.inventory?.voiceRecordings ?? 0;
  return { feedAnswers, sendableFeedAnswers, postDrafts, heldTranscripts, indeterminate,
    voiceRecordings, voiceRecordingIds: review.ids,
    total: feedAnswers + postDrafts + heldTranscripts + voiceRecordings };
}

export function sendableSignOutWorkCount(inventory: SignOutUnsentInventory | null): number {
  if (!inventory) return 0;
  const sendableFeed = inventory.sendableFeedAnswers ?? inventory.feedAnswers;
  return sendableFeed + inventory.voiceRecordings + inventory.heldTranscripts;
}

export type SignOutSaveStatus = "saved" | "sent" | "failed";

export function signOutSaveStatus(
  before: SignOutUnsentInventory, after: SignOutUnsentInventory | null, keepRecordings: boolean, hadError: boolean,
): SignOutSaveStatus | null {
  const retained = keepRecordings ? after?.voiceRecordings ?? 0 : 0;
  if (hadError || sendableSignOutWorkCount(after) > retained) return "failed";
  if (!after || after.indeterminate || after.total !== retained) return null;
  const beforeRetained = keepRecordings ? before.voiceRecordings : 0;
  return before.feedAnswers > 0 && before.feedAnswers === before.total - beforeRetained ? "sent" : "saved";
}

function subscribeOnline(notify: () => void) {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
  };
}
const noopSubscription = () => () => {};
const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
export function useSignOutOnline(active: boolean) {
  return useSyncExternalStore(active ? subscribeOnline : noopSubscription, isOnline, () => true);
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function formatUnsentSummary(inventory: SignOutUnsentInventory): string {
  const parts: string[] = [];
  if (inventory.feedAnswers > 0) parts.push(plural(inventory.feedAnswers, "unsent Feed answer"));
  if (inventory.postDrafts > 0) parts.push(plural(inventory.postDrafts, "post draft"));
  if (inventory.voiceRecordings > 0) parts.push(plural(inventory.voiceRecordings, "voice recording"));
  if (inventory.heldTranscripts > 0) parts.push(plural(inventory.heldTranscripts, "unsaved transcript"));
  if (parts.length === 0) return "No unsent items on this device.";
  if (parts.length === 1) return parts[0]!;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
