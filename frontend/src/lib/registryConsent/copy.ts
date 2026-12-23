// TC-3547: every word the Home finish-setup card and the finish-setup notice show. The notice reuses the card's words, so
// a change to them is one edit here.

/** The Home card that offers to publish the owner's registry record, shown only to an unregistered account. */
export const FINISH_SETUP_BANNER_COPY = {
  lead: "Let your apps find your space",
  support:
    "Apps outside TinyCloud One can't find your space until you publish where it lives. " +
    "This is a public record: anyone can see your account address, the names of your spaces and which servers hold them. " +
    "It doesn't include anything stored in your spaces. " +
    "You can update this record anytime in Settings, or clear it when you erase your account.",
  action: "Publish",
} as const;

/** The notice a finish-setup link opens when the owner did not just read the card: the card's title, body and button. */
export const FINISH_SETUP_NOTICE_COPY = {
  title: FINISH_SETUP_BANNER_COPY.lead,
  body: FINISH_SETUP_BANNER_COPY.support,
  publish: FINISH_SETUP_BANNER_COPY.action,
  cancel: "Cancel",
} as const;

/**
 * The Home card that adds the spaces missing from the owner's storage settings (their public registry record). The public
 * record words match the finish-setup card's.
 */
export const REPAIR_STORAGE_BANNER_COPY = {
  lead: "Add new spaces to your storage settings",
  support:
    "TinyCloud has new spaces that aren't in your storage settings yet. Add them so your apps and agents can use them. " +
    "OpenKey will ask you to approve. This updates your public record: anyone can see your account address, the names of " +
    "your spaces and which servers hold them. It doesn't include anything stored in your spaces.",
  action: "Update storage settings",
  working: "Updating…",
  failed: "Your storage settings couldn't be updated.",
  retry: "Try again",
  repaired: "Storage settings updated.",
} as const;
