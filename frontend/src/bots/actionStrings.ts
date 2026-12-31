// Every owner-visible word of a proposal from the owner's main bot (TC-3793): the card on Home and in its chat, what
// the card collapses to, and the chat lines after a decision. Monica's words; nothing else in the app writes these.
import { BOTS_STRINGS } from "./botsStrings";

const BOT = BOTS_STRINGS.mainName;

/** "A", "A and B", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export const ACTION_STRINGS = {
  title: (names: string) => `${BOT} wants to send this message to ${names}:`,
  label: `Written by ${BOT}`,
  footer: "Each bot gets the message exactly as written and replies in its own chat. Sending uses your daily allowance.",
  /** Shown only when the bot read a web page or another bot's message first. */
  outside: `${BOT} read a web page or someone else’s message before writing this, so send only if it is what you expect.`,
  /** A recipient that is no longer one of the owner's bots. */
  missing: "a deleted bot",
  send: "Send",
  decline: "Don’t send",
  sendFailed: "Couldn’t send that. Try again.",
  /** A Send tapped after the chat read the owner's meetings, feed or chats: nothing goes out, and the card says why. */
  held: "Not sent. This chat has your private data in it, so messages from it to other bots are paused until you start a new chat.",

  /** What a card collapses to. */
  sending: "Sending…",
  sent: (sent: string) => `Sent to ${sent}.`,
  partly: (sent: string, failed: string) => `Sent to ${sent}. Couldn’t reach ${failed}.`,
  notSent: "Couldn’t send it. Nothing was sent.",
  declined: "You chose not to send it.",
  expired: "This request expired. Nothing was sent.",

  /** App-originated lines in the chat. Without names (a reload), the line says "other bots". */
  lineSent: (names: string) => `You sent ${BOT}’s message to ${names}.`,
  lineDeclined: (names: string) => `You chose not to send ${BOT}’s message to ${names}.`,
  otherBots: "other bots",

  /** One-tap confirmation card for a mutating secret-backed request after reading private or outside data. */
  secretCallTitle: (method: string, host: string) => `${BOT} wants to send a ${method} request to ${host}`,
  secretCallPath: "Path",
  secretCallSecret: "Secret",
  secretCallBody: "Request body",
  secretCallFooter: "Only this exact request will be sent once. Your secret value stays hidden from TrustBot.",
  secretCallAllowOnce: "Allow once",
  secretCallDecline: "Don’t allow",
  secretCallSending: "Sending request…",
  secretCallDone: (method: string, host: string) => `Sent ${method} request to ${host}.`,
  secretCallFailed: (method: string, host: string) => `Couldn’t complete ${method} request to ${host}.`,
  secretCallDeclined: "You chose not to allow this request.",
  secretCallExpired: "This request expired. Nothing was sent.",
  secretCallLineAllowed: (method: string, host: string) => `You allowed ${BOT}’s ${method} request to ${host}.`,
  secretCallLineDeclined: (method: string, host: string) => `You chose not to allow ${BOT}’s ${method} request to ${host}.`,

  /** Non-answering inline comments on pending action proposals. */
  commentPlaceholder: "Add a comment without approving",
  commentSend: "Add comment",
  commentNotApproval: "This doesn’t approve or decline the request.",
  commentSecretBlocked: "Remove secrets or approval links before posting a comment.",
  commentLimitReached: "This card has reached the 10-comment limit.",
  commentFailed: "Couldn’t save that comment. Try again.",
} as const;
