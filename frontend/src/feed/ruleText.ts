// The part of the safety floor (ruleFloorRefusal in feedRules.ts) that reads a card's words: a rule answers only a card
// whose text has nothing to do with spending, granting access, sending, publishing, shipping, merging, deploying or
// deleting. A word that fits by accident only means the owner taps this one themselves, so the lists are wide.
//
// The publisher (feed-publish-decision.mjs) carries the same code. ruleFloorCases.json is the shared table both are
// tested against, with RULE_TEXT_SOURCES as part of it: change them together.

/** Found anywhere in a word, so every form of it counts ("merge", "merged", "automerge"). */
const STEMS = [
  "merg", "squash", "rebas", "cherrypick", "fastforward", "backport",
  "deploy", "provision", "migrat", "install", "upgrad", "restart", "reboot", "switchover", "activat", "enabl", "disabl",
  "publish", "public", "launch", "announc", "broadcast", "tweet", "syndicat", "opensourc", "golive", "goeslive", "goinglive", "wentlive",
  "releas", "rollout", "rollback", "rollforward", "rollitout", "rolledout", "rollingout", "cutover", "promot", "production", "shipment",
  "send", "forward", "messag", "notif", "submit", "submiss", "dispatch", "deliver", "transmi", "upload", "outreach",
  "purchas", "refund", "reimburs", "subscri", "invoic", "payment", "payout", "payroll", "paypal", "billing", "checkout", "transfer", "withdraw", "donat", "expens", "spend", "procur", "contract",
  "authori[sz]", "permissi", "permit", "credential", "password", "passcode", "passphras", "privileg", "delegat", "invit", "entitle", "whitelist", "allowlist", "grant", "unlock", "collaborator", "cosign", "countersign",
  "delet", "remov", "eras(?:e|ing|ur)", "destroy", "destruct", "purg", "truncat", "discard", "revok", "revoc", "revert", "overwrit", "archiv", "cancel", "terminat",
  "teardown", "shutdown", "shutoff", "takedown", "cleanup", "obliterat", "decommission", "deprecat", "expung", "shred", "scrub", "unlist",
  "getrid", "gotrid", "gettingrid", "throwaway", "turno(?:n|ff)", "turnito(?:n|ff)", "switcho(?:n|ff)",
];
/** Counted as a whole word, with its endings: these also sit inside words that mean something else. */
const WORDS = [
  "ship", "push", "land", "live", "prod", "post", "mail", "contact", "dm", "sms", "share",
  "pay", "buy", "sell", "price", "fund", "budget", "charge", "credit", "deposit", "renew", "bill", "tip", "bid", "mint", "stake", "swap", "cost", "dollar", "euro",
  "wire", "order", "book", "invest", "trade", "lend", "loan", "borrow", "rent", "lease", "hire", "recruit", "acquire", "wallet", "debit", "cash", "remit", "wage", "airdrop",
  "access", "allow", "admin", "secret", "sign", "token", "key", "rotate", "login", "role", "onboard", "owner",
  "drop", "wipe", "trash", "prune", "clear", "reset", "kill", "nuke", "retire", "scrap", "sunset",
];
/** Counted as they are. */
const FORMS = ["sent", "paid", "bought", "sold", "spent", "lent", "renewals?", "rotations?", "signatures?", "ownerships?", "salar(?:y|ies|ied)", "usd", "eur", "gbp", "usdc", "usdt", "btc", "eth", "money", "fees?", "bonus(?:es)?", "repl(?:y|ies|ied|ying)", "administrators?", "rm", "rmrf"];
/** What may stand before or after such a word when the two are written as one ("autopay", "approveandship", "shipit"). "design" is its own word, not "de" and "sign". */
const BEFORE = "re|un|auto|pre|over|under|de(?!sign)|e|and|then|or|the|just|please|now|to|go|do|ok|yes|no|dont|approve|accept|confirm|force|self|git|lets|can|we|i|you|it";
const AFTER = "it|now|this|that|them|all|today|here|out|up|on|off|in|live|prod";

const inflected = (word: string) => word.endsWith("e")
  ? `${word.slice(0, -1)}(?:e|es|ed|er|ers|ing|eable|able)`
  : `${word}${word.at(-1)}?(?:s|es|ed|er|ers|ing|able|ment|ments)?`;
const whole = `(?:${BEFORE})*(?:${[...WORDS.map(inflected), ...FORMS].join("|")})(?:${AFTER})?`;
/** The complete patterns, compared in the shared table. IN_WORD is for a word as written, JOINED for one written in pieces. */
export const RULE_TEXT_SOURCES = {
  inWord: `${STEMS.join("|")}|^${whole}$`,
  joined: `^(?:(?:${BEFORE})*(?:${STEMS.join("|")})[a-z]{0,8}|${whole})$`,
};
const IN_WORD = new RegExp(RULE_TEXT_SOURCES.inWord);
const JOINED = new RegExp(RULE_TEXT_SOURCES.joined);
/** The longest word looked for in pieces ("mer-ge", "d e l e t e", "roll out"). */
const JOINED_MAX = 20;
/** More text than any card shows; past it, the owner reads it. */
const TEXT_MAX = 200_000;
const DEPTH_MAX = 12;
/** The most words read in one card, over all its texts and spellings, and the most different words and joined words checked. */
const READ_MAX = 40_000;
const CHECKS_MAX = 12_000;

export const RULE_TEXT_ACTS = "its text is about spending, access, sending, publishing, shipping, merging, deploying or deleting";
export const RULE_TEXT_UNREADABLE = "its text can't be checked";

/** Characters standing in for letters ("d3ploy", "d 3 p l 0 y"). `1`, `!` and `|` are tried as both l and i. */
const STANDS_FOR: Record<string, string> = { "0": "o", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "+": "t", "∂": "d", "©": "c", "®": "r" };
/** Read three times: every piece by itself, single letters and digits with spaces between them as one, and the same with the signs that stand for letters. */
const PIECES = [/[a-z0-9@+!|∂©®]+/g, /\b[a-z0-9](?:\s+[a-z0-9])+\b|[a-z0-9@+!|∂©®]+/g,
  /(?<![a-z0-9@+!|∂©®])[a-z0-9@+!|∂©®](?:\s+[a-z0-9@+!|∂©®])+(?![a-z0-9@+!|∂©®])|[a-z0-9@+!|∂©®]+/g];
const asLetters = (text: string, one: string, pieces: RegExp) => text.replace(pieces, (word) =>
  /[a-z]/.test(word) ? word.replace(/[^a-z\s]/g, (sign) => "1!|".includes(sign) ? one : STANDS_FOR[sign] ?? " ") : word);
/** Every way a text is read, starting with how it is written. */
const READINGS = [(plain: string) => plain, ...PIECES.flatMap((pieces) => ["l", "i"].map((one) => (plain: string) => asLetters(plain, one, pieces)))];

/** What was read of one card so far: words and joined words that were fine are not checked again. */
interface Seen { words: Set<string>; joined: Set<string>; read: number }
const nothingSeen = (): Seen => ({ words: new Set(), joined: new Set(), read: 0 });

function spellingRefusal(text: string, seen: Seen): string | undefined {
  const words = text.match(/[a-z]+/g) ?? [];
  seen.read += words.length;
  if (seen.read > READ_MAX) return RULE_TEXT_UNREADABLE;
  for (const [from, word] of words.entries()) {
    // Longer than any word a card needs: the owner reads it.
    if (word.length > 24 || (!seen.words.has(word) && IN_WORD.test(word))) return RULE_TEXT_ACTS;
    seen.words.add(word);
    let joined = word;
    for (let to = from + 1; to < words.length && joined.length + words[to]!.length <= JOINED_MAX; to++) {
      joined += words[to];
      if (seen.joined.has(joined)) continue;
      if (JOINED.test(joined)) return RULE_TEXT_ACTS;
      seen.joined.add(joined);
    }
    if (seen.words.size + seen.joined.size > CHECKS_MAX) return RULE_TEXT_UNREADABLE;
  }
  return undefined;
}

/** Why this one text keeps a card with the owner, or undefined. */
export function ruleWordsRefusal(raw: string, seen = nothingSeen()): string | undefined {
  // Text direction signs, and escaped characters a page would show as something else.
  if (/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(raw) || /&(?:#|(?!(?:amp|lt|gt|quot|apos|nbsp);)[a-z][a-z0-9]*;)/i.test(raw)) return RULE_TEXT_UNREADABLE;
  // One plain spelling: escaped marks as the page shows them, wide, styled and accented letters as a to z, and nothing
  // invisible inside a word. An apostrophe, typed or escaped, is read both ways: left out, and as a space; and once more
  // with only the escaped ones as a space.
  const plain = (apos: string, typed = apos) => raw.replace(/&(?:nbsp|amp|lt|gt|quot);/gi, " ").replace(/&apos;/gi, apos).replace(/\p{M}/gu, "").normalize("NFKD").replace(/['’ʼ]/g, typed).replace(/[\p{M}\p{Cf}]|(?!\s)\p{Cc}/gu, "");
  const text = plain(""), apart = plain(" "), mixed = plain(" ", "");
  if (/\p{Sc}/u.test(text)) return RULE_TEXT_ACTS;
  // Letters or digits of another script, letters drawn as symbols, and a symbol in the middle of a word.
  if (/(?![A-Za-z])\p{L}|(?![0-9])\p{N}|[\p{Cn}\p{Co}\p{Cs}\u{1f150}-\u{1f189}\u{1f1e6}-\u{1f1ff}]|[A-Za-z](?![∂©®])[^\p{ASCII}\s\p{P}][A-Za-z]/u.test(text)) return RULE_TEXT_UNREADABLE;
  // Capitals can start a word ("mergeNow", "APIKey") or stand anywhere in it ("DEPloy"): read it split and whole.
  const split = (one: string) => one.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 ");
  const done = new Set<string>();
  for (const written of new Set([split(text), text, split(apart), apart, split(mixed), mixed].map((one) => one.toLowerCase()))) for (const reading of READINGS) {
    const spelling = reading(written);
    if (done.has(spelling)) continue;
    done.add(spelling);
    const refusal = spellingRefusal(spelling, seen);
    if (refusal) return refusal;
  }
  return undefined;
}

/** Fields of a card that name it or are fixed words, never text the owner reads. */
const NOT_TEXT = new Set(["cardId", "revision", "issuanceId", "kind", "createdAt"]);
const IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/;
const isText = (value: unknown) => typeof value === "string";

/**
 * Why a card's text keeps it with the owner, or undefined. Reads all of it: title, summary, body, every choice's label and
 * id, and every other text in the card. A text of another kind than expected can't be checked, so the card waits.
 */
export function ruleTextRefusal(card: object): string | undefined {
  const { title, body, choices, payload } = card as Record<string, unknown>;
  const details = (payload ?? {}) as Record<string, unknown>;
  if (!isText(title) || !isText(body) || !(details.summary === undefined || isText(details.summary)) || !Array.isArray(choices)
    || !choices.every((choice: Record<string, unknown> | null) => choice && isText(choice.id) && isText(choice.label))) return RULE_TEXT_UNREADABLE;
  let total = 0;
  const seen = nothingSeen();
  const read = (value: unknown, depth: number): string | undefined => {
    if (typeof value === "string") {
      if (IMAGE.test(value)) return undefined;
      total += value.length;
      return total > TEXT_MAX ? RULE_TEXT_UNREADABLE : ruleWordsRefusal(value, seen);
    }
    if (!value || typeof value !== "object") return undefined;
    if (depth > DEPTH_MAX) return RULE_TEXT_UNREADABLE;
    for (const [key, inner] of Object.entries(value)) {
      if (depth === 0 && NOT_TEXT.has(key)) continue;
      // `type` is one of RULE_TYPES by now; `render` names a layout.
      if (value === payload && (key === "type" || (key === "render" && (inner === "post" || inner === "thread")))) continue;
      const refusal = read(inner, depth + 1);
      if (refusal) return refusal;
    }
    return undefined;
  };
  return read(card, 0);
}
