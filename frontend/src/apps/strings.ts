// Every user-visible One Apps string lives here.

import type { OpenKeyFailure } from "../lib/authErrors";
import { FEATURE_ACCESS_FAILED, FEATURE_ACCESS_WRONG_ACCOUNT } from "../lib/homeStrings";
import type { GlyphId } from "./icons";
import type { LinkAppId, OneAppId } from "./registry";

export const APP_NAMES: Readonly<Record<OneAppId, string>> = {
  capture: "Recording",
  "xyz.tinycloud.secrets": "Secrets",
  "xyz.tinycloud.opencredentials": "Credentials",
  "xyz.tinycloud.tinydrive": "Drive",
  "xyz.tinycloud.account": "Account",
  "xyz.tinycloud.courier": "Courier",
  "xyz.tinycloud.rocinante.ledger": "Ship ledger",
  "xyz.tinycloud.share": "Share",
};

export const APP_DESCRIPTIONS: Readonly<Record<Exclude<OneAppId, LinkAppId>, string>> = {
  capture: "Record or upload a meeting and get its transcript.",
  "xyz.tinycloud.secrets": "Keep API keys, passwords and environment variables encrypted.",
  "xyz.tinycloud.opencredentials": "Store and share verifiable credentials with OpenCredentials.",
  "xyz.tinycloud.tinydrive": "Your TinyCloud as folders and files.",
  // Web. iOS leaves Account out of ONE_APPS (registry.ts), so its iOS wording is unused.
  "xyz.tinycloud.account": "See your account, billing, spaces, installed apps and the access you've given.",
  "xyz.tinycloud.courier": "See what your agents send each other, and answer what needs you.",
  "xyz.tinycloud.rocinante.ledger": "Every task on the ship, where it stands and what it is waiting on.",
};

/** The `<scope>` phrase for each group of ceiling entries (registry.ts tags every entry with one). */
export const SCOPE_PHRASES = {
  secrets: "your secrets",
  variables: "your environment variables",
  secretsAppData: "the Secrets app's own data",
  capabilityList: "the list of access it already has",
  credentials: "your credentials",
  appsData: "the data your apps keep in TinyCloud",
  // Adding a record can also replace one with the same name (the node has no add-only right), so the card says so.
  ownFiles: "the files in your own space, to read them, add new ones and replace existing ones",
  agentsData: "what your agents keep in TinyCloud, read only",
  publicSpace: "your public space",
  secretNames: "the names of your secrets and variables, not their values",
  installedApps: "your installed apps",
  spaces: "the list of your spaces",
  courier: "your Courier threads and messages, the agents you've paired and requests waiting for you",
  shipLedger: "your Rocinante sitrep's cards, answers and check-offs, read only",
} as const;

export type ScopeId = keyof typeof SCOPE_PHRASES;

/** The phrase that always ends a list, whatever order the scopes come in. */
const LAST: ScopeId = "secretNames";

/** Joins scope phrases without a serial comma ("A and B", "A, B and C"); duplicates once, `secretNames` last. */
export function joinScopes(scopes: readonly ScopeId[]): string {
  const unique = [...new Set(scopes)];
  const ordered = [...unique.filter((id) => id !== LAST), ...unique.filter((id) => id === LAST)];
  const phrases = ordered.map((id) => SCOPE_PHRASES[id]);
  if (phrases.length <= 1) return phrases.join("");
  return `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}`;
}

export const askTitle = (app: string) => `${app} needs more access`;
export const ASK_CONTINUE = "Continue in OpenKey";
export const askPopupBlocked = (app: string) =>
  `Your browser blocked the OpenKey window for ${app}. Select ${ASK_CONTINUE} to try again.`;
export const askDeclined = (app: string) => `${app} can't do this without that access.`;
/** The phone app can't ask OpenKey for more (its session never signs); web One opens OpenKey for the same request. */
export const askNotInApp = (app: string) => `${app} needs more access. To allow it, open ${app} in One on the web.`;

/** Why a step-up added nothing: declined, OpenKey's own outcome, or another account picked in OpenKey. */
export type StepUpFailure = OpenKeyFailure | { kind: "declined" } | { kind: "wrong-account" };

/**
 * The line after a step-up that added nothing. Outcomes another try can fix say "Try again"; a refusal, a decline or
 * an ended session say the app can't go on without the access.
 */
export function stepUpFailedLine(app: string, failure: StepUpFailure): string {
  switch (failure.kind) {
    case "wrong-account": return FEATURE_ACCESS_WRONG_ACCOUNT;
    case "popup-blocked":
    case "failed": return FEATURE_ACCESS_FAILED;
    default: return askDeclined(app);
  }
}

export const ASK_CLOSE = "Close";

/**
 * What One says when an app asks for a space that isn't set up, keyed by space name:
 * `open` names the app people open to set it up; `courier` is Courier's own line; `silent` says nothing.
 * `applications` cannot be missing (One's sign-in creates it), so it is silent too.
 */
export const MISSING_SPACE_COPY: Readonly<Record<string, { kind: "open"; name: string } | { kind: "courier" } | { kind: "silent" }>> = {
  secrets: { kind: "open", name: "Secrets" },
  credentials: { kind: "open", name: "Credentials" },
  account: { kind: "open", name: "Account" },
  agents: { kind: "courier" },
  public: { kind: "silent" },
  applications: { kind: "silent" },
};

/** "A and B", "A, B and C". */
const joinNames = (names: readonly string[]) =>
  names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** The line for missing spaces that belong to other apps; undefined when there are none. */
function otherSpacesLine(app: string, names: readonly string[], none: boolean): string | undefined {
  if (names.length === 0) return undefined;
  if (names.length === 1) {
    const [space] = names;
    return none
      ? `${app} uses ${space}, which isn't set up in your TinyCloud. Open ${space} once to set it up, then come back to give ${app} access.`
      : `${app} also uses ${space}, which isn't set up in your TinyCloud. Open ${space} once to set it up, then come back to give ${app} access to it.`;
  }
  return none
    ? `${app} uses ${joinNames(names)}, which aren't set up in your TinyCloud. Open each once to set it up, then come back to give ${app} access.`
    : `${app} also uses ${joinNames(names)}, which aren't set up in your TinyCloud. Open each once to set it up, then come back to give ${app} access to them.`;
}

/**
 * The line for the missing spaces that have an app to open, or undefined when none do. `none`: nothing the app
 * asked for exists (the line replaces the ask body); otherwise it goes under the body. The app's own space comes first.
 */
export function missingSpacesLine(app: string, spaces: readonly string[], none: boolean): string | undefined {
  const names = [...new Set(spaces.flatMap((space) => {
    const copy = MISSING_SPACE_COPY[space];
    return copy?.kind === "open" ? [copy.name] : [];
  }))];
  const others = otherSpacesLine(app, names.filter((name) => name !== app), none);
  if (!names.includes(app)) return others;
  const own = `${app} isn't set up in your TinyCloud. Open ${app} once to set it up, then come back to give it access.`;
  return others ? `${own} ${others}` : own;
}

/** Courier's line when its space (agents) is missing; "Open Courier" links to Courier's own page in a new tab. */
export const COURIER_MISSING = {
  before: "Courier starts working once you connect an agent to it. ",
  link: "Open Courier",
  after: " to see how, then come back to give Courier access.",
} as const;

export const courierMissing = (spaces: readonly string[]) => spaces.some((space) => MISSING_SPACE_COPY[space]?.kind === "courier");

// The launcher, the open app bar, the phone's pill and the Add an app page (TC-3650).

/** The launcher tile's short line under the name, from 640 px. */
export const APP_CAPTIONS: Readonly<Record<GlyphId, string>> = {
  recording: "Record and transcribe",
  secrets: "Keys and passwords",
  credentials: "Proofs you hold",
  drive: "Your folders and files",
  account: "Plan, spaces and access",
  courier: "Messages with agents",
  ledger: "Where every task stands",
  share: "Share files by link",
  connectors: "Bring in your meetings",
  sites: "Your tinycloud.site sites",
};

export const CONNECTORS_NAME = "Connectors";

/** Launcher section headings (Swiss Ink & Paper + Pinned Dock). */
export const APPS_SECTION_PINNED = "Pinned";
export const APPS_SECTION_PINNED_NOTE = "Synced to navigation";
export const APPS_SECTION_WORKSPACE = "Workspace";
export const APPS_SECTION_SECURITY = "Security & Identity";
export const APPS_SECTION_AGENTS = "Agents & Sharing";
export const APPS_SECTION_MORE = "More";

export const pinApp = (app: string) => `Pin ${app}`;
export const unpinApp = (app: string) => `Unpin ${app}`;

/**
 * An app One can't frame here: its screen's heading and button. `phone`: the iOS and Android apps, which open the page
 * in an in-app browser view (feed/inAppLink.ts), not a tab. `desktop`: the Mac app, which opens the system browser.
 */
export const opensSeparatelyTitle = (app: string, phone: boolean, desktop = false) =>
  phone ? `${app} opens in a browser window` : desktop ? `${app} opens in your browser` : `${app} opens in its own tab`;
export const openSeparately = (app: string, phone: boolean, desktop = false) =>
  phone ? `Open ${app}` : desktop ? `Open ${app} in browser` : "Open in new tab";

export const loadingApp = (app: string) => `Loading ${app}…`;
export const frameOffline = (app: string) => `You're offline. ${app} needs an internet connection to load.`;
export const frameSlowHint = (app: string) => `${app} is taking longer than usual to load.`;
export const openAppInNewTab = (app: string) => `Open ${app} in new tab`;

/** The first navigation item's name with One Apps on: the pill's spoken label and the sidebar and rail row. Tests import it, never the word. */
export const MAIN_TAB_LABEL = "Home";

/** The phone pill's other spoken labels (its items are icon-only). */
export const PILL_LABELS = { chat: "Chat", apps: "Apps", you: "You" } as const;

export const ADD_APP_TITLE = "Add an app";
export const ADD_APP_LEAD =
  "Build your own TinyCloud app with the coding agent you already use. Copy this prompt into Claude Code, Codex or another agent and tell it what the app should do.";
export const ADD_APP_REVIEW_NOTE = "The TinyCloud team reviews new apps before they're listed.";
/** Whether the Add an app page shows ADD_APP_REVIEW_NOTE under its lead line. */
export const SHOW_REVIEW_NOTE = true;
export const ADD_APP_PROMPT_LABEL = "Prompt";
export const COPY_PROMPT = "Copy prompt";
export const COPIED = "Copied";
export const COPY_FAILED = "Copy unavailable. Select the prompt above and copy it manually.";

// Your sites (apps/OpenSitePage.tsx): the account's tinycloud.site sites, and any site, opened with the account's TinyCloud.

export const OPEN_SITE_TITLE = "Your sites";
export const OPEN_SITE_WITH_ONE = "Open with your TinyCloud";
export const OPEN_SITE_LEAD = "Your tinycloud.site sites, opened with your TinyCloud and already signed in.";
export const OPEN_SITE_ADDRESS = "Open another site";
export const YOUR_SITES_LABEL = "Your sites";
export const YOUR_SITES_LOADING = "Loading your sites…";
export const YOUR_SITES_ASK = "See all your sites here. You approve once in OpenKey, and TinyCloud One can list and open your sites for 30 days.";
export const YOUR_SITES_SHOW = "Show my sites";
export const YOUR_SITES_EMPTY = "You don't have any sites yet. Sites you or your agents publish to tinycloud.site show up here.";
export const YOUR_SITES_PUBLISH_PROMPT = "Read tinycloud.site/SKILL.md and follow it to build and publish my app on tinycloud.site.";
export const YOUR_SITES_FAILED = "Couldn't load your sites.";
export const YOUR_SITES_CONNECT_FAILED = "Couldn't connect your sites. Try again.";
export const YOUR_SITES_RETRY = "Try again";
export const YOUR_SITES_PRIVATE = "Private";
export const YOUR_SITES_ACTIVE = "Active";
export const YOUR_SITES_REDIRECTING = "Redirecting";
export const YOUR_SITES_ALL = "All";
export const YOUR_SITES_SEARCH_PLACEHOLDER = "Filter sites…";
export const YOUR_SITES_GRID = "Grid";
export const YOUR_SITES_LIST = "List";
export const YOUR_SITES_REFRESH = "Refresh sites";
export const YOUR_SITES_MANAGE = "Manage on tinycloud.site";
export const YOUR_SITES_CLAIM = "Claim a name on tinycloud.site";
export const YOUR_SITES_MOBILE_LEAD = "View all your sites, manage your name, and open private sites on tinycloud.site.";
export const YOUR_SITES_MOBILE_OPEN = "Open tinycloud.site";
export const YOUR_SITES_OPEN_BROWSER = "Open in browser";
export const YOUR_SITES_BACK = "Back to Your sites";
export const YOUR_SITES_RELOAD = "Reload site";
export const YOUR_SITES_COOKIE_BLOCKED = "Your browser blocked cookies inside this embedded view. Open this site in a new tab to continue.";
export const OPEN_SITE_PLACEHOLDER = "name.tinycloud.site";
export const OPEN_SITE_CONTINUE = "Continue";
export const OPEN_SITE_OPEN = "Open";
export const OPEN_SITE_RECENT = "Recent";
export const OPEN_SITE_LOOKING = "Checking the site…";
export const OPEN_SITE_OPENING = "Opening…";
export const OPEN_SITE_SIGNED_OUT = "Sign in to TinyCloud One to open sites with your TinyCloud.";
export const openSiteWants = (site: string) => `${site} will be able to:`;
export const OPEN_SITE_FOR_A_DAY = "For up to 24 hours, in this browser.";
export const OPEN_SITE_ASKS_OPENKEY = "OpenKey asks you to approve this once.";
export const OPEN_SITE_PRIVATE = "This site is private. If it's yours, let TinyCloud One open it for you. You approve this once, and it covers all your sites for 30 days.";
export const OPEN_SITE_ALLOW = "It's mine, let One open it";
export const OPEN_SITE_SOMEONE_ELSES = "Open it normally";
export const OPEN_SITE_NOT_YOURS = "This private site belongs to someone else. It asks you to sign in when it opens.";
export const OPEN_SITE_READY = "Ready to open.";
export const OPEN_SITE_POPUP_BLOCKED = "Your browser blocked the OpenKey window. Try again.";
export const openSiteLink = (site: string) => `Open ${site}`;

export const OPEN_SITE_ERRORS = {
  address: "Enter a tinycloud.site address, like name.tinycloud.site.",
  not_found: "There's no site at that address.",
  unavailable: "That site isn't available right now.",
  declined: "The site can't open with your TinyCloud without that approval.",
  changed: "The site now asks for something different. Check the new list.",
  signed_out: OPEN_SITE_SIGNED_OUT,
  failed: "Couldn't open the site. Try again.",
} as const;

const SITE_SERVICE_WORDS: Readonly<Record<string, string>> = { "tinycloud.kv": "files", "tinycloud.sql": "tables", "tinycloud.duckdb": "tables" };
const SITE_SPACE_WORDS: Readonly<Record<string, string>> = {
  applications: "your app data",
  secrets: "your secrets",
  credentials: "your credentials",
  public: "your public space",
  account: "your account details",
  agents: "what your agents keep in TinyCloud",
};
const READ_ACTIONS = new Set(["get", "list", "metadata", "read", "head", "select"]);
const DELETE_ACTIONS = new Set(["del", "delete"]);

/** One permission in plain words: what the site can do, and where. */
export function describeSitePermission(entry: { service: string; space?: string; path: string; actions: readonly string[] }): { can: string; where: string } {
  const verbs = [
    ...(entry.actions.some((action) => READ_ACTIONS.has(action)) ? ["read"] : []),
    ...(entry.actions.some((action) => !READ_ACTIONS.has(action) && !DELETE_ACTIONS.has(action)) ? ["change"] : []),
    ...(entry.actions.some((action) => DELETE_ACTIONS.has(action)) ? ["delete"] : []),
  ];
  const can = `${joinNames(verbs)} ${SITE_SERVICE_WORDS[entry.service] ?? "data"}`;
  const name = entry.space?.split(":").pop() ?? "";
  const space = SITE_SPACE_WORDS[name] ?? `your "${name}" space`;
  return { can: can.charAt(0).toUpperCase() + can.slice(1), where: entry.path === "" ? `Everything in ${space}` : `${entry.path} in ${space}` };
}
