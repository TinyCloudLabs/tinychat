// TC-2808: supervisor-owned journal and receipt barrier, outside all sandbox binds.
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { recoverMessageAddress } from "viem";
import { isRecord } from "./guards";
import type { BotLayout } from "./layout";
import { APP_DECISIONS, parseSecretLine } from "./asks";
import { BOT_KEY, botIdFor } from "./owner";

const DOMAIN = "tinychat.bot-history.storage/v1\n";
/** Where the backend saves a bot's records in its owner's space; a sibling's receipt must name the path it wrote. */
const HISTORY_PREFIX = "xyz.tinycloud.tinychat/threads/bots/v1/";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
// Both names reach the same production TinyCloud node (one node DID): node.tinycloud.xyz through Cloudflare, the default
// since TC-2923, and tee.node.tinycloud.xyz, the default before it. A receipt signed under either name is for that node.
// The backend and frontend use sameTinyCloudNode from @tinyboilerplate/core; this service builds on its own.
const PRODUCTION_NODE_ORIGINS = ["https://node.tinycloud.xyz", "https://tee.node.tinycloud.xyz"];
const sameNode = (host: unknown, expected: string) => host === expected
  || (typeof host === "string" && PRODUCTION_NODE_ORIGINS.includes(host) && PRODUCTION_NODE_ORIGINS.includes(expected));
export interface HistoryOptions { signerDid: string; host: string; policy: "notice-then-expiry-30-days" }
export type ActivityRecord = {
  type: "activity";
  id: string;
  count: number;
  at: string;
} & ({ verb: "ran_commands" | "changed_files" } | { verb: "messaged_bot"; targetKey: string });
/** `bot` is a sibling's key. It is inside the batch, so it is inside the hash the backend signs. Main's batches have none. */
export interface JournalBatch { v: 1; generation: string; seq: number; challenge: string; record: unknown; bot?: string }
export interface ExpiryNotice { id: string; expiresAt: number; firstAttemptAt: number; deliveredAt?: number; deleteAt?: number }
export function noticeDeadline(notice: ExpiryNotice, renderedAt: number): number {
  if (notice.deleteAt !== undefined) return notice.deleteAt;
  const base = Math.max(notice.expiresAt, notice.firstAttemptAt) + 30 * 86_400_000;
  return renderedAt > base ? renderedAt + 30 * 86_400_000 : base;
}
export interface StagedHistory { seq: number; challenge: string; batchHash: string; envelope: unknown }
export interface HistoryGrantUpdate { kind: "extend" | "revoke" | "expire"; cid: string; revision: number }
export interface HistoryPermission { validUntil: number; grant?: HistoryGrantUpdate; revoked?: true }

export function matchesHistoryGrant(permission: HistoryPermission | undefined, grant: HistoryGrantUpdate): boolean {
  return permission?.grant?.cid === grant.cid && permission.grant.revision === grant.revision;
}

/** Grant generations count up by one per change; a few lost pushes is the most a bot misses. */
const MAX_REVISION_JUMP = 16;
/** A bot that holds no tag has no generation to count from, so the bound is absolute. */
const MAX_UNTAGGED_REVISION = 1024;

export function revokeRevisionInReach(current: HistoryPermission | undefined, grant: HistoryGrantUpdate): boolean {
  const held = current?.grant?.revision;
  return held === undefined ? grant.revision <= MAX_UNTAGGED_REVISION : grant.revision <= held + MAX_REVISION_JUMP;
}

export function updateHistoryPermission(current: HistoryPermission | undefined, validUntil: number,
  grant?: HistoryGrantUpdate, now = Date.now()): HistoryPermission | undefined {
  if (grant?.kind === "revoke") {
    if (!Number.isFinite(validUntil) || validUntil > now) throw new Error("invalid_permission_expiry");
    // A revoke names the grant it ends. It also ends an untagged permission, which has no grant to match, and one an
    // older grant holds when the extend for the revoked generation never arrived. How far past the held generation a
    // revoke may reach is bounded: a revoke is final for its generation, so a huge number would block every later grant.
    const supersedes = current !== undefined && (!current.grant || grant.revision > current.grant.revision) &&
      revokeRevisionInReach(current, grant);
    if (!(matchesHistoryGrant(current, grant) || supersedes) || current?.revoked) return current;
    return { validUntil, grant, revoked: true };
  }
  if (!Number.isFinite(validUntil) || validUntil <= now) throw new Error("invalid_permission_expiry");
  if (current?.grant) {
    if (!grant || grant.revision < current.grant.revision) return current;
    if (grant.revision === current.grant.revision &&
      (!matchesHistoryGrant(current, grant) || current.revoked || validUntil < current.validUntil)) return current;
  } else if (!grant && validUntil < (current?.validUntil ?? 0)) return current;
  return { validUntil, grant };
}

/** A sibling can receive a revoke while it still has no working directory or history journal. */
const revocationPath = (layout: BotLayout) => layout.dataDir + ".history-revocation.json";

export function readHistoryRevocation(layout: BotLayout): HistoryPermission | undefined {
  const path = revocationPath(layout);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("invalid_history_revocation");
  const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(saved) || typeof saved.validUntil !== "number" || !Number.isFinite(saved.validUntil) ||
    !isRecord(saved.grant) || saved.grant.kind !== "revoke" || typeof saved.grant.cid !== "string" ||
    saved.grant.cid === "" || typeof saved.grant.revision !== "number" ||
    !Number.isSafeInteger(saved.grant.revision) || saved.grant.revision < 0) {
    throw new Error("invalid_history_revocation");
  }
  const { cid, revision } = saved.grant;
  return { validUntil: saved.validUntil, grant: { cid, revision, kind: "revoke" }, revoked: true };
}

export function saveHistoryRevocation(layout: BotLayout, permission: HistoryPermission): void {
  saveHistoryFile(revocationPath(layout), permission);
}

export function removeHistoryRevocation(layout: BotLayout): void {
  rmSync(revocationPath(layout), { force: true });
  rmSync(revocationPath(layout) + ".new", { force: true });
}

function saveHistoryFile(path: string, value: object): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Remove the name first so a planted link, hard link included, is never written through; O_EXCL fails if it reappears.
  rmSync(path + ".new", { force: true });
  const file = openSync(path + ".new", constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(file, JSON.stringify(value)); fsyncSync(file); } finally { closeSync(file); }
  renameSync(path + ".new", path);
  const dir = openSync(directory, "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

interface Journal { v: 1; generation: string; owner: string; key?: string; legacyPending: boolean; batches: JournalBatch[]; receipts: unknown[]; draft?: { text: string }; notice?: ExpiryNotice; permissionValidUntil?: number; permissionGrant?: HistoryGrantUpdate; staged?: StagedHistory }
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
export class HistoryJournal {
  readonly #path: string;
  #state: Journal;
  constructor(readonly layout: BotLayout, readonly options: HistoryOptions) {
    this.#path = join(layout.dataDir, "history.json");
    if (existsSync(this.#path)) {
      if (!lstatSync(this.#path).isFile()) throw new Error("invalid_history_journal");
      this.#state = JSON.parse(readFileSync(this.#path, "utf8"));
      const key = this.#state.key;
      if (this.#state.v !== 1 || !Array.isArray(this.#state.batches) || !Array.isArray(this.#state.receipts)
        || this.#state.receipts.length > this.#state.batches.length || !/^[a-f0-9]{32}$/.test(this.#state.generation)
        || (key !== undefined && !BOT_KEY.test(key)) || (layout.botKey !== undefined && layout.botKey !== key)
        || typeof this.#state.owner !== "string" || botIdFor(this.#state.owner, key) !== layout.botId
        || this.#state.batches.some((batch, i) => batch.seq !== i + 1 || batch.generation !== this.#state.generation || !/^[a-f0-9]{64}$/.test(batch.challenge) || batch.bot !== key)) throw new Error("invalid_history_journal");
      const notice = this.#state.notice;
      if (notice && (!/^[a-f0-9]{64}$/.test(notice.id) || !Number.isFinite(notice.expiresAt) || !Number.isFinite(notice.firstAttemptAt)
        || notice.firstAttemptAt < notice.expiresAt || (notice.deliveredAt !== undefined && (!Number.isFinite(notice.deliveredAt)
          || notice.deliveredAt < notice.firstAttemptAt || notice.deleteAt !== noticeDeadline({ ...notice, deleteAt: undefined }, notice.deliveredAt)))
        || (notice.deliveredAt === undefined && notice.deleteAt !== undefined))) throw new Error("invalid_history_notice");
      if (this.#state.draft) this.finishDraft({ type: "interrupted" });
    } else {
      this.#state = { v: 1, generation: randomBytes(16).toString("hex"), owner: "", ...(layout.botKey ? { key: layout.botKey } : {}), legacyPending: existsSync(layout.stateSnapshot), batches: [], receipts: [] };
    }
  }
  #save() {
    saveHistoryFile(this.#path, this.#state);
  }
  begin(owner: string, reserve: number) {
    if (botIdFor(owner, this.#state.key) !== this.layout.botId || (this.#state.owner && this.#state.owner !== owner)) throw new Error("history_owner_mismatch");
    if (Buffer.byteLength(JSON.stringify(this.#state)) + reserve > MAX_JOURNAL_BYTES) throw new Error("history_full");
    this.#state.owner = owner;
    this.#save();
  }
  append(record: unknown) {
    if (!this.#state.owner) throw new Error("history_owner_missing");
    const batch: JournalBatch = { v: 1, generation: this.#state.generation, seq: this.#state.batches.length + 1, challenge: randomBytes(32).toString("hex"), record, ...(this.#state.key ? { bot: this.#state.key } : {}) };
    if (Buffer.byteLength(JSON.stringify(this.#state)) + Buffer.byteLength(JSON.stringify(batch)) > MAX_JOURNAL_BYTES) throw new Error("history_full");
    this.#state.batches.push(batch);
    this.#save();
  }
  startDraft() { this.#state.draft = { text: "" }; this.#save(); }
  delta(text: string) {
    if (!this.#state.draft) throw new Error("history_draft_missing");
    this.#state.draft.text += text;
    this.#save();
  }
  finishDraft(outcome: Record<string, unknown>) {
    if (!this.#state.draft) throw new Error("history_draft_missing");
    const text = this.#state.draft.text;
    delete this.#state.draft;
    this.append({ type: "assistant", text, outcome, at: new Date().toISOString() });
  }
  get permission(): HistoryPermission | undefined {
    const { permissionValidUntil, permissionGrant } = this.#state;
    return permissionValidUntil === undefined ? undefined : {
      validUntil: permissionValidUntil,
      grant: permissionGrant,
      ...(permissionGrant?.kind === "revoke" ? { revoked: true } : {}),
    };
  }
  permissionExpired(expiresAt: number, owner: string, now = Date.now(), grant?: HistoryGrantUpdate) {
    if (!Number.isFinite(expiresAt) || expiresAt > now) throw new Error("invalid_permission_expiry");
    const current = this.permission;
    if (grant?.kind === "revoke") {
      const next = updateHistoryPermission(current, expiresAt, grant, now);
      if (next === current) return;
    } else {
      if (grant && current?.grant && !matchesHistoryGrant(current, grant)) return;
      if (current?.revoked || (current?.validUntil ?? 0) > expiresAt) return;
    }
    this.begin(owner, 0);
    if (grant?.kind === "revoke") {
      this.#state.permissionValidUntil = expiresAt;
      this.#state.permissionGrant = grant;
    }
    if (!this.#state.notice || this.#state.notice.expiresAt !== expiresAt) {
      this.#state.notice = { id: randomBytes(32).toString("hex"), expiresAt, firstAttemptAt: now };
    }
    this.#save();
  }
  permissionActive(validUntil: number, now = Date.now(), grant?: HistoryGrantUpdate) {
    const current = this.permission;
    const next = updateHistoryPermission(current, validUntil, grant, now);
    if (!next || next === current) return;
    // TC-3933: the first grant starts the archive.
    if (!this.everGranted) this.#state.legacyPending = false;
    this.#state.permissionValidUntil = next.validUntil;
    this.#state.permissionGrant = next.grant;
    delete this.#state.notice; this.#save();
  }
  notice(): ExpiryNotice | undefined { return this.#state.notice ? { ...this.#state.notice } : undefined; }
  // Acknowledgment is a client-reported render; only backend receive time controls deletion.
  acknowledgeNotice(id: string, receivedAt: number, now = Date.now()) {
    const notice = this.#state.notice;
    if (!notice || notice.id !== id) throw new Error("notice_mismatch");
    if (notice.deliveredAt !== undefined) return;
    if (!Number.isFinite(receivedAt) || receivedAt > now || receivedAt < notice.firstAttemptAt) throw new Error("notice_date_mismatch");
    notice.deliveredAt = receivedAt; notice.deleteAt = noticeDeadline(notice, receivedAt);
    this.#save();
  }
  expiryDue(now = Date.now()): boolean {
    const notice = this.#state.notice;
    return !!notice && notice.deliveredAt !== undefined && notice.deleteAt !== undefined && now >= notice.deleteAt;
  }
  get legacyPending(): boolean { return this.#state.legacyPending; }
  /**
   * TC-3933: the owner has granted archiving at least once, so the journal is owed to the archive: a grant is on record,
   * a receipt was accepted (journals from before permissionValidUntil was kept have none), or one has expired and left its notice. A bot that never had one has no archive to be covered by.
   */
  get everGranted(): boolean { return this.#state.permissionValidUntil !== undefined || this.#state.notice !== undefined || this.#state.receipts.length > 0; }
  messages() {
    return this.#state.batches.flatMap(batch => {
      const record = batch.record as { type?: string; text?: string; at?: string; origin?: string; decision?: string; secret?: unknown; outcome?: { messageId?: string } };
      const app = record.type === "user" && record.origin === "app";
      const decision = app ? ([...APP_DECISIONS, "action_approved", "action_declined"] as const).find(known => known === record.decision) : undefined;
      const secret = decision ? parseSecretLine(record.secret) : undefined;
      return (record.type === "user" || record.type === "assistant") && typeof record.text === "string"
        ? [{ id: record.type === "assistant" && typeof record.outcome?.messageId === "string" ? record.outcome.messageId : `history-${batch.generation}-${batch.seq}`, role: record.type === "user" ? "user" as const : "bot" as const, text: record.text, at: record.at ?? "",
          ...(app ? { origin: "app" as const } : {}),
          ...(decision ? { decision } : {}),
          ...(secret ? { secret } : {}) }] : [];
    });
  }
  activities(): ActivityRecord[] {
    return this.#state.batches.flatMap(({ record }) =>
      isRecord(record) && record.type === "activity" ? [record as unknown as ActivityRecord] : []);
  }
  stage(staged: StagedHistory) {
    const batch = this.#state.batches[this.#state.receipts.length];
    if (!batch || staged.seq !== batch.seq || staged.challenge !== batch.challenge || staged.batchHash !== hash(JSON.stringify(batch))) throw new Error("history_stage_mismatch");
    if (Buffer.byteLength(JSON.stringify(this.#state)) + Buffer.byteLength(JSON.stringify(staged)) > MAX_JOURNAL_BYTES) throw new Error("history_full");
    const previous = this.#state.staged;
    // The backend only requests a replacement while the old ciphertext is absent from KV.
    // Allow the rollout transition or a newer version of the same named key.
    if (previous && JSON.stringify(previous) !== JSON.stringify(staged)) {
      const from = previous.envelope;
      const to = staged.envelope;
      if (!isRecord(from) || !isRecord(to) || to.v !== 2 || typeof to.keyPath !== "string" ||
          to.networkId !== from.networkId || to.aad !== from.aad ||
          typeof to.keyVersion !== "number" || !Number.isSafeInteger(to.keyVersion) || to.keyVersion < 1) {
        throw new Error("history_stage_conflict");
      }
      const legacy = from.v === 1 && from.keyPath === undefined;
      const rotated = from.v === 2 && from.keyPath === to.keyPath && typeof from.keyVersion === "number" &&
        Number.isSafeInteger(from.keyVersion) && from.keyVersion > 0 && to.keyVersion > from.keyVersion;
      if (!legacy && !rotated) throw new Error("history_stage_conflict");
    }
    this.#state.staged = staged; this.#save();
  }
  pending(): (JournalBatch & { staged?: StagedHistory }) | undefined {
    const batch = this.#state.batches[this.#state.receipts.length];
    return batch ? { ...batch, ...(this.#state.staged?.seq === batch.seq ? { staged: this.#state.staged } : {}) } : undefined;
  }
  get covered(): boolean { return !this.#state.draft && !this.#state.legacyPending && this.#state.receipts.length === this.#state.batches.length; }
  async verifyCoverage(): Promise<boolean> {
    if (!this.covered) return false;
    for (let i = 0; i < this.#state.receipts.length; i++) await this.#verify(this.#state.receipts[i], this.#state.batches[i]);
    return this.covered;
  }
  async #verify(receipt: unknown, batch: JournalBatch | undefined) {
    const { body, signature } = receipt as { body: Record<string, unknown>; signature: `0x${string}` };
    if (!batch || !body || typeof signature !== "string") throw new Error("invalid_history_receipt");
    const { owner, botId, generation, seq, challenge, batchHash, host, spaceId, ciphertextHash, v } = body;
    if (v !== 1 || owner !== this.#state.owner || botId !== this.layout.botId || generation !== batch.generation || seq !== batch.seq
      || challenge !== batch.challenge || batchHash !== hash(JSON.stringify(batch)) || !sameNode(host, this.options.host)
      || typeof spaceId !== "string" || !/^tinycloud:pkh:eip155:1:0x[a-fA-F0-9]{40}:applications$/.test(spaceId)
      || spaceId.split(":")[4]?.toLowerCase() !== this.#state.owner.split(":")[4]?.toLowerCase()
      || typeof ciphertextHash !== "string" || !/^[a-f0-9]{64}$/.test(ciphertextHash)) throw new Error("invalid_history_receipt");
    // A sibling's receipt also names the sibling and the exact path its record was written to.
    const key = this.#state.key;
    if (key !== undefined && (body.key !== key || body.path !== `${HISTORY_PREFIX}${this.layout.botId}/${batch.generation}/${batch.seq}-${batch.challenge}`)) throw new Error("invalid_history_receipt");
    const signer = await recoverMessageAddress({ message: DOMAIN + JSON.stringify(body), signature });
    if (`did:pkh:eip155:1:${signer.toLowerCase()}` !== this.options.signerDid.toLowerCase()) throw new Error("history_wrong_signer");
  }
  async accept(receipt: unknown) {
    const batch = this.#state.batches[this.#state.receipts.length];
    await this.#verify(receipt, batch);
    // The await above may overlap a message append; the pending sequence must still be this batch.
    if (!batch || this.pending()?.challenge !== batch.challenge) throw new Error("history_receipt_stale");
    this.#state.receipts.push(receipt);
    delete this.#state.staged;
    this.#save();
  }
}
