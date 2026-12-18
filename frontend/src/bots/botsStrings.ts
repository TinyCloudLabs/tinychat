// Every owner-visible string of the tiny bots surfaces (TC-2808). Copy goes to Monica from here.

/** The main bot's name until the owner renames it (TC-3790). Its key stays `main` in code, addresses and storage. */
export const MAIN_BOT_NAME = "TrustBot";
/** The main bot's name before TC-3790. No other bot may take it, so none is mistaken for the main one. */
export const MAIN_BOT_OLD_NAME = "Main";

export const BOTS_STRINGS = {
  ask: "What do you want done?",
  send: "Send",
  mainName: MAIN_BOT_NAME,
  mainHandle: `@${MAIN_BOT_NAME}`,
  working: (name: string) => `${name}, working`,
  openMain: `Open ${MAIN_BOT_NAME}'s chat`,
  messageMain: `Message ${MAIN_BOT_NAME}`,
  sendToMain: `Send to ${MAIN_BOT_NAME}`,
  modelLine: "Runs on a confidential model.",
  mainSettings: `${MAIN_BOT_NAME} settings`,
  backToChat: "Back to chat",
  tryAgain: "Try again",
  signIn: "Sign in",
  historySignedOut: "Your session expired. Sign in again to see earlier messages.",
  historyLoading: "Loading older messages…",
  historyFailed: `Couldn't load your older messages with ${MAIN_BOT_NAME}.`,
  // Monica, TC-3823, 2026-11-23.
  historyUnreadable: `Some earlier messages with ${MAIN_BOT_NAME} can't be opened with your current encryption key.`,
  // Monica, TC-3887, 2026-11-22. The button reopens the encryption request the owner declined.
  reviewRequest: "Review request",
  errors: {
    bot_unavailable: `${MAIN_BOT_NAME} can't be reached right now.`,
    reply_interrupted: "The connection ended before a result arrived. Check the conversation before sending again.",
    turn_timeout: "{name} reached the time limit for this task.",
    model_unavailable: `${MAIN_BOT_NAME}'s model isn't answering. Try again later.`,
    busy: `${MAIN_BOT_NAME} is still working on your last message. Send this one when it replies.`,
    history_unavailable: "Your message wasn't sent. TinyCloud couldn't access saved chat history. Reconnect and try again.",
    at_capacity: "{name} can't start right now because TinyCloud is running as many bots as it can. Your message wasn't sent. Try again shortly.",
    invalid: `That message is too long for ${MAIN_BOT_NAME}. Shorten it to 8,000 characters or fewer.`,
    signed_out: `Your session expired. Sign in again to talk to ${MAIN_BOT_NAME}.`,
    failed: `${MAIN_BOT_NAME}'s reply didn't come through.`,
    history_declined: "You’re signed in. Unlock private chat in OpenKey before sending a message to {name}.",
    // The service refuses an address while its erase runs (503 account_erasing); the owner's new account waits for it.
    account_erasing: "Your previous account is still being erased. This can take up to an hour.",
  },
} as const;

export type BotsErrorCode = keyof typeof BOTS_STRINGS.errors;

/**
 * Where TrustBot's model runs, said plainly (TC-4558). The line above the chat and the panel's environment row
 * follow the runtime actually in use, so a confidential-model claim never shows while another provider answers.
 * `local`: a model on this device. `tee`: TinyCloud's hosted confidential model. `byo-cloud`: the owner's own
 * account at an AI provider, outside TinyCloud's confidential enclave.
 */
export type RuntimeRegime = "local" | "tee" | "byo-cloud";

export interface BotRuntime {
  regime: RuntimeRegime;
  /** The provider's display name, e.g. "Anthropic"; used for `byo-cloud`. */
  provider?: string;
  /** Where TrustBot itself runs for `byo-cloud`: this device (the desktop runner) or the cloud. */
  runner?: "device" | "cloud";
}

/** TinyCloud's hosted confidential model: what a private bot runs on until the owner picks something else. */
export const HOSTED_RUNTIME: BotRuntime = { regime: "tee" };

export const RUNTIME_STRINGS = {
  header: (runtime: BotRuntime): string => {
    if (runtime.regime === "local") return "Runs locally on this device.";
    if (runtime.regime === "byo-cloud") return `Runs on ${runtime.provider ?? "your AI provider"} using your account.`;
    return BOTS_STRINGS.modelLine;
  },
  panelRow: (runtime: BotRuntime, awake: boolean): string => {
    if (runtime.regime === "local") return "This device · Local model";
    if (runtime.regime === "byo-cloud") return `${runtime.runner === "device" ? "This device" : "Cloud"} · ${runtime.provider ?? "Your AI provider"}`;
    return `TinyCloud TEE · ${awake ? "awake" : "asleep"}`;
  },
  description: (runtime: BotRuntime): string => {
    if (runtime.regime === "local") {
      return "Your chats and TinyCloud data stay on this device for inference. Nothing is sent to an external AI provider.";
    }
    if (runtime.regime === "byo-cloud") {
      const provider = runtime.provider ?? "your AI provider";
      return `Prompts and any TinyCloud data ${MAIN_BOT_NAME} reads are sent directly to ${provider} under your ${provider} account terms, outside TinyCloud's confidential enclave.`;
    }
    return "Runs in hardware-isolated cloud compute. Your prompts are not used for training.";
  },
} as const;

/** The Model & runtime settings (TC-4558). Plain, one line each; no warning walls. */
export const MODEL_RUNTIME_STRINGS = {
  title: "Model & runtime",
  options: {
    "tinycloud-hosted": { label: "TinyCloud (Confidential)", description: "Managed by TinyCloud. No setup." },
    local: { label: "Local model on this device", description: "Use a model running on this computer, like Ollama, MLX or llama.cpp." },
    "byo-cloud": { label: "Your own AI account", description: "Use your own API key from Anthropic, OpenAI, Google Gemini or OpenRouter." },
  },
  needsDesktop: "Available in the TinyCloud One desktop app.",
  active: "In use",
  vendor: "Provider",
  localServer: "Local server",
  model: "Model",
  modelPlaceholder: "Model name",
  serverAddress: "Server address",
  customEndpoint: "Custom endpoint",
  apiKey: "API key",
  getKey: (vendor: string) => `Get a ${vendor} key`,
  keyStaysHere: "Your key stays on this device. It's never saved to TinyCloud.",
  testAndUse: "Test and use",
  testing: "Testing…",
  useTinyCloud: "Use TinyCloud",
  switched: (label: string) => `${MAIN_BOT_NAME} now uses ${label}.`,
  /** Why a connection test failed, as `testFailed`'s reason. */
  test: {
    notRunning: (server: string) => `${server} isn't answering at that address.`,
    unreachable: (provider: string) => `${provider} isn't answering.`,
    refused: (provider: string) => `${provider} didn't accept that key.`,
    unexpected: (provider: string) => `${provider} didn't answer with a list of models.`,
    noModel: (provider: string, model: string) => `${provider} doesn't offer a model named ${model}.`,
  },
  testFailed: (reason: string, current: string) => `Couldn't connect: ${reason} ${MAIN_BOT_NAME} is still using ${current}.`,
  needModel: "Enter a model name.",
  needKey: "Paste your API key.",
  badAddress: "Use an address on this computer, like http://127.0.0.1:11434.",
  saveFailed: `Couldn't save that, so ${MAIN_BOT_NAME}'s model is unchanged. Try again.`,
  loadFailed: `Couldn't load ${MAIN_BOT_NAME}'s model setting.`,
  offlineTitle: "When this computer is offline",
  offline: {
    "tinycloud-tee": { label: "Use TinyCloud confidential fallback", description: "Messages from your phone or the web run on TinyCloud's confidential model and credits. Your API keys stay on this computer." },
    "wait-for-device": { label: "Wait until this computer is online", description: "Nothing is sent off this computer. Messages wait until it's back." },
  },
} as const;

/** Vendor presets: display name, where to get a key (Principle 16), and a one-line instruction. */
export const BYO_VENDORS = {
  anthropic: { name: "Anthropic", keyUrl: "https://console.anthropic.com/settings/keys", hint: "Create a key in the Anthropic Console, then paste it here." },
  openai: { name: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", hint: "Create a key on the OpenAI platform, then paste it here." },
  "google-gemini": { name: "Google Gemini", keyUrl: "https://aistudio.google.com/apikey", hint: "Create a key in Google AI Studio, then paste it here." },
  openrouter: { name: "OpenRouter", keyUrl: "https://openrouter.ai/keys", hint: "Create a key on OpenRouter, then paste it here." },
} as const;

export const LOCAL_SERVERS = {
  ollama: "Ollama",
  mlx: "MLX",
  "llama-cpp": "llama.cpp",
  "lm-studio": "LM Studio",
  "local-openai-compat": "Other OpenAI-compatible server",
} as const;

/** The owner-visible line for an error; `name` is the bot's name, the main bot's until the bot view passes the real one. */
export function botsErrorText(code: BotsErrorCode, name: string = MAIN_BOT_NAME): string {
  return BOTS_STRINGS.errors[code].replace("{name}", name);
}

// Monica, TC-2808, 2026-11-12. Keep the disclosure in one constant for copy review.
export const HISTORY_EXPIRY_NOTICE = `Your TinyCloud permission expired on {expiryDate}. ${MAIN_BOT_NAME}'s chat history on our server will be deleted on {deletionDate}. Reconnect TinyCloud before then to save it to your space.`;
export const HISTORY_RECONNECT_LABEL = "Reconnect TinyCloud";

// Web access panel strings.
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const WEB_ACCESS_STRINGS = {
  title: "Web access",
  offDescription: `${MAIN_BOT_NAME} can't search the web or read pages.`,
  presets: {
    off: { label: "Off", description: `${MAIN_BOT_NAME} can't search the web or read pages.` },
    listed: { label: "Only sites you list", description: `${MAIN_BOT_NAME} searches and reads pages only on the sites you list.` },
    any: { label: "Search and read any public site", description: `${MAIN_BOT_NAME} can search the web and open any public page.` },
  },
  listLabel: `Sites ${MAIN_BOT_NAME} may use`,
  listHint: "One site per line, like docs.example.com. Subdomains are included. For shared domains like github.io, list your own site, like you.github.io.",
  listPlaceholder: "docs.example.com",
  listError: "Use site names like example.com, one per line, up to 50. Shared domains like github.io or co.uk need your own name in front, like you.github.io.",
  warningTitle: `Let ${MAIN_BOT_NAME} use the web?`,
  warningFace: "Using the web can be risky for your agent. Turn it on with care.",
  warningLearnMore: "Learn more",
  warningBody: `A web page can hide instructions meant for an AI. ${MAIN_BOT_NAME} might follow them and put things you've told it into a search or a web address. Searches go to our search provider, Tavily. Our server fetches pages, so the sites see our server, not you. Don't open or paste links ${MAIN_BOT_NAME} gives you unless you trust them.`,
  warningBodyAny: `This setting lets ${MAIN_BOT_NAME} open pages you've never seen, and any of them could try this. "Only sites you list" is safer, but anyone who can post on those sites could still try it.`,
  warningConfirm: "Turn on",
  warningCancel: "Not now",
  save: "Save",
  saving: "Saving…",
  unavailable: "Web access isn't working right now. Try again later.",
  loadFailed: `Couldn't load ${MAIN_BOT_NAME}'s web access setting. Reload the page to try again.`,
  saveFailed: `Couldn't save that, so ${MAIN_BOT_NAME}'s web access is unchanged. Try again.`,
  /** Today's use, or nothing yet (the line is hidden). */
  usageLine: (today: { searches: number; pages: number }) =>
    today.searches + today.pages === 0 ? "" : `Searched ${plural(today.searches, "time", "times")} and read ${plural(today.pages, "page", "pages")} today.`,
} as const;

// The bot view in the Chat slot (TC-3325). The same sentences as Main's chat above, with the bot's own name, so
// for Main they read exactly as they do today.
export const BOT_VIEW_STRINGS = {
  messageBot: (name: string) => `Message ${name}`,
  sendToBot: (name: string) => `Send to ${name}`,
  historyFailed: (name: string) => `Couldn't load your earlier messages with ${name}.`,
  historyUnreadable: (name: string) => `Some earlier messages with ${name} can't be opened with your current encryption key.`,
  errors: {
    bot_unavailable: (name: string) => `${name} can't be reached right now.`,
    reply_interrupted: (name: string) => botsErrorText("reply_interrupted", name),
    turn_timeout: (name: string) => botsErrorText("turn_timeout", name),
    model_unavailable: (name: string) => `${name}'s model isn't answering. Try again later.`,
    busy: (name: string) => `${name} is still working on your last message. Send this one when it replies.`,
    history_unavailable: () => BOTS_STRINGS.errors.history_unavailable,
    at_capacity: (name: string) => botsErrorText("at_capacity", name),
    invalid: (name: string) => `That message is too long for ${name}. Shorten it to 8,000 characters or fewer.`,
    signed_out: (name: string) => `Your session expired. Sign in again to talk to ${name}.`,
    failed: (name: string) => `${name}'s reply didn't come through.`,
    history_declined: (name: string) => botsErrorText("history_declined", name),
    account_erasing: (name: string) => botsErrorText("account_erasing", name),
  } satisfies Record<BotsErrorCode, (name: string) => string>,
  /** HISTORY_EXPIRY_NOTICE with the bot's own name. */
  historyExpiryNotice: (name: string) => HISTORY_EXPIRY_NOTICE.replace(`${MAIN_BOT_NAME}'s chat history`, `${name}'s chat history`),
  /** The bots under Chat in the navigation. */
  botsList: "Bots",
  newBot: "New bot",
  /** A bot's row when it replied while another bot was on screen. */
  unseen: (name: string) => `${name}, new reply`,
  // The Chat view choice in Settings: owner-approved copy, verbatim.
  chatView: {
    label: "Chat view",
    classic: "Classic",
    bots: "Bots",
    helper: "Classic shows one chat. Bots gives each bot its own chat.",
    notAdmitted: "Bots aren't available on this account. Classic chat works as before.",
  },
} as const;

// The activity lines and the bot's panel (TC-3325). Every word is in the plan's sections "Activity lines" and
// "Activity panel", except those marked as asked of the copy owner.
export const BOT_ACTIVITY_STRINGS = {
  ranCommands: (count: number) => (count === 1 ? "Ran 1 command" : `Ran ${count} commands`),
  changedFiles: (count: number) => (count === 1 ? "Changed 1 file" : `Changed ${count} files`),
  activity: "Activity",
  environment: "Environment",
  /** "Regular · asleep" for a bot whose environment says so; a private bot's row names its runtime (RUNTIME_STRINGS). */
  environmentRow: (environment: "private" | "regular", awake: boolean, runtime: BotRuntime = HOSTED_RUNTIME) =>
    environment === "regular" ? `Regular · ${awake ? "awake" : "asleep"}` : RUNTIME_STRINGS.panelRow(runtime, awake),
  // For the copy owner: not in the plan.
  noActivity: "No activity",
  closePanel: "Close",
} as const;

export const CREATE_BOT_STRINGS = {
  title: "New bot",
  name: "Name your bot",
  saveHistory: "Save chat history in TinyCloud",
  saveHistoryHelp: "Save an encrypted copy in your space from the first approved chat onward. OpenKey may ask for approval.",
  created: "Bot created",
  historyUnconfirmed: (name: string) => `${name} is ready, but we couldn’t confirm that chat history will be saved in TinyCloud.`,
  openChat: "Open chat",
  shape: "Shape",
  colour: "Colour",
  cancel: "Cancel",
  create: "Create",
  creating: "Creating…",
  duplicate: "You already have a bot with that name.",
  invalidName: "Use 1 to 24 characters for your bot's name.",
  /** `mainName` is the main bot's name as the roster has it. */
  cap: {
    flat3: {
      count: (used: number, max: number) => `${used} of ${max} bots`,
      atLimit: (max: number, _hasOtherBot: boolean, mainName: string) => `You have ${max} bots, the most your account can have. Delete a bot other than ${mainName} to make a new one.`,
      refused: (max: number, _hasOtherBot: boolean, mainName: string) => `You already have ${max} bots. Delete a bot other than ${mainName} to make a new one.`,
    },
    table: {
      count: (used: number, max: number) => `${used} of ${max} private ${max === 1 ? "bot" : "bots"}`,
      atLimit: (max: number, hasOtherBot: boolean, mainName: string) => hasOtherBot
        ? `You have ${max} private ${max === 1 ? "bot" : "bots"}, the most your plan includes. Delete one other than ${mainName} to make a new one.`
        : max === 1 ? `Your plan includes ${max} private bot, and ${mainName} is it.` : "",
      refused: (max: number, hasOtherBot: boolean, mainName: string) => hasOtherBot
        ? `You already have ${max} private ${max === 1 ? "bot" : "bots"}, the most your plan includes. Delete one other than ${mainName} to make a new one.`
        : max === 1 ? `${mainName} is the only private bot your plan includes.` : "",
    },
  },
  failed: "Couldn't create your bot. Try again.",
  shapes: {
    pebble: "Pebble", sprout: "Sprout", drop: "Drop", clover: "Clover", bloom: "Bloom",
    cloud: "Cloud", ghost: "Ghost", bean: "Bean", comet: "Comet", petal: "Petal",
    squish: "Squish", moon: "Moon", star: "Star",
  },
  colours: {
    blue: "Blue", teal: "Teal", green: "Green", lime: "Lime", yellow: "Yellow",
    orange: "Orange", red: "Red", pink: "Pink", purple: "Purple", indigo: "Indigo", slate: "Slate",
  },
} as const;

// The bot panel's Edit and Delete bot (TC-3325). "Edit" and "Delete bot" are the plan's; the rest is for the copy owner.
export const BOT_MANAGE_STRINGS = {
  edit: "Edit",
  deleteBot: "Delete bot",
  save: "Save",
  saving: "Saving…",
  saveFailed: "Couldn't save your changes. Try again.",
  deleteTitle: (name: string) => `Delete ${name}?`,
  deleteBody: "Any chat history already saved in your TinyCloud space will stay there.",
  deleting: "Deleting…",
  deleteFailed: "Couldn't delete your bot. Try again.",
} as const;

// Main's Meetings read setting (TC-3792). Dates arrive already formatted.
const MAIN = BOTS_STRINGS.mainName;
export const MEETINGS_ACCESS_STRINGS = {
  title: "Meetings",
  off: `${MAIN} can't read your meetings.`,
  allow: `Let ${MAIN} read them`,
  confirmTitle: `Let ${MAIN} read your meetings?`,
  confirmBody: `${MAIN} can read your recordings, transcripts and meeting notes for up to 90 days, renewing automatically while you're signed in. It can't change them. What it reads goes to the AI model service to write its answer. After reading private data, write calls with a secret and messages to other bots still require your confirmation.`,
  confirm: "Allow meetings",
  cancel: "Not now",
  on: (date: string) => `${MAIN} can read your meetings until ${date} (renews automatically).`,
  turnOff: "Turn off",
  ended: `${MAIN}'s access to your meetings has ended.`,
  failed: "Couldn't change this. Try again.",
} as const;

// Main's Feed and chats read setting (TC-3794): the same shape as MEETINGS_ACCESS_STRINGS.
export const FEED_CHATS_ACCESS_STRINGS = {
  title: "Feed and chats",
  off: `${MAIN} can't read your feed or your chats.`,
  allow: `Let ${MAIN} read them`,
  confirmTitle: `Let ${MAIN} read your feed and chats?`,
  confirmBody: `${MAIN} can read your feed cards and your chats with AI models for up to 90 days, renewing automatically while you're signed in. It can't answer cards or change anything. What it reads goes to the AI model service to write its answer. After reading private data, write calls with a secret and messages to other bots still require your confirmation.`,
  confirm: "Allow feed and chats",
  cancel: "Not now",
  on: (date: string) => `${MAIN} can read your feed and chats until ${date} (renews automatically).`,
  turnOff: "Turn off",
  ended: `${MAIN}'s access to your feed and chats has ended.`,
  failed: "Couldn't change this. Try again.",
} as const;

// Main's uploaded files read setting: the same shape as MEETINGS_ACCESS_STRINGS.
export const FILES_ACCESS_STRINGS = {
  title: "Uploaded files",
  off: `${MAIN} can't read your uploaded files.`,
  allow: `Let ${MAIN} read them`,
  confirmTitle: `Let ${MAIN} read your uploaded files?`,
  confirmBody: `${MAIN} can read the documents and files you upload to your TinyCloud for up to 90 days, renewing automatically while you're signed in. It can't edit or delete them. What it reads goes to the AI model service to write its answer. After reading private data, write calls with a secret and messages to other bots still require your confirmation.`,
  confirm: "Allow uploaded files",
  cancel: "Not now",
  on: (date: string) => `${MAIN} can read your uploaded files until ${date} (renews automatically).`,
  turnOff: "Turn off",
  ended: `${MAIN}'s access to your uploaded files has ended.`,
  failed: "Couldn't change this. Try again.",
} as const;

export const READ_MODEL_DISCLOSURE = "Your assistant sends what it reads to the model that answers you.";
export const TELEGRAM_READ_SCOPE = "With separate OpenKey approval, your assistant can read all Telegram chats collected by TinyCloud Inbox for up to 30 days, including new chats unless you exclude them.";

export const TELEGRAM_ACCESS_STRINGS = {
  title: "Telegram",
  off: `${MAIN} can't read your Telegram chats.`,
  allow: `Let ${MAIN} read them`,
  confirmTitle: `Let ${MAIN} read your Telegram chats?`,
  confirmBody: `${TELEGRAM_READ_SCOPE} ${READ_MODEL_DISCLOSURE}`,
  confirm: "Allow for 30 days",
  cancel: MEETINGS_ACCESS_STRINGS.cancel,
  on: (date: string) => `${MAIN} can read your Telegram chats until ${date}.`,
  turnOff: MEETINGS_ACCESS_STRINGS.turnOff,
  ended: `${MAIN}'s access to your Telegram chats has ended.`,
  failed: MEETINGS_ACCESS_STRINGS.failed,
} as const;

// Inline one-tap access offer cards rendered beneath TrustBot's reply.
export const ACCESS_OFFER_STRINGS = {
  meetingsTitle: `Let ${MAIN} read your meetings?`,
  meetingsEnded: `${MAIN}'s access to your meetings has ended.`,
  allowMeetings: "Allow meetings",
  feedChatsTitle: `Let ${MAIN} read your feed and chats?`,
  feedChatsEnded: `${MAIN}'s access to your feed and chats has ended.`,
  allowFeedChats: "Allow feed and chats",
  filesTitle: `Let ${MAIN} read your uploaded files?`,
  filesEnded: `${MAIN}'s access to your uploaded files has ended.`,
  allowFiles: "Allow uploaded files",
  webOffTitle: `Let ${MAIN} use the web?`,
  webSiteTitle: (host: string) => `Let ${MAIN} read ${host}?`,
  allowHost: (host: string) => `Allow ${host}`,
  allowAnySite: "Allow any site",
  allowWebAccess: "Allow web access",
  notNow: "Not now",
  outside: `${MAIN} read outside content before asking for this.`,
  hostLimit: "Your allowed site list is full (50 sites). Remove one in Web access settings to add another.",
  failed: "Couldn't update access. Try again.",
  continuingLine: "Access allowed — continuing…",
} as const;

// TC-4423: shown after the owner turns a read area off and the grant's revoke at the node did not finish. `date` is
// when the grant ends by itself, when known.
export const READ_REVOKE_PENDING = (date: string | undefined) =>
  `We couldn't cancel ${MAIN}'s approval yet.${date ? ` It ends on ${date}.` : ""}`;

// The owner's "Start a new chat" with Main (TC-3808).
export const NEW_CHAT_STRINGS = {
  start: "Start a new chat",
  confirmTitle: `Start a new chat with ${MAIN}?`,
  confirmBody: `${MAIN} forgets this conversation, and any open questions are closed. Earlier messages leave this view, and those saved in your TinyCloud show here when you next open the page, though ${MAIN} doesn't remember them. Your settings stay.`,
  confirm: "Start new chat",
  cancel: "Cancel",
  started: "New chat started.",
  busy: `${MAIN} is busy. Try again in a moment.`,
  archivePending: `${MAIN} is saving this chat to your history. Try again in a moment.`,
  failed: "Couldn't change this. Try again.",
} as const;
