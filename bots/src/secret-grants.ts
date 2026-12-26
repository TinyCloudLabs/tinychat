// Secret requests, gateway side. For each request the supervisor sends (PUT /bots/<botId>/secrets/<id>), the gateway:
//  1. makes a fresh Ed25519 key that will hold the grant, and a P-256 key OpenKey encrypts the result to;
//  2. signs a one-tap OpenKey approval request: read ONE secret (kv get vault/secrets/NAME in the owner's "secrets"
//     space) and decrypt with the owner's default network, suggesting one hour (or the hours Main asked for) and
//     letting the owner pick up to MAX_GRANT_SECONDS (seven days, OpenKey's cap on a grant that reaches secrets);
//  3. polls OpenKey for the result itself, checks it (below), seals it with the key and keeps it on its own volume;
//  4. reports approved / declined / expired / failed to the supervisor when it drains (POST .../secrets/drain);
//  5. reads the value only to make a call_with_secret call (secret-call.ts), and never returns it.
// DELETE .../secrets/<id> (Stop now, decline, expiry, the end of access, a retry) unlinks the sealed file and drops
// the in-memory copy and the node session. JS can't zero memory, so that is all it promises.
//
// Before a result is kept (Bobbie's review, 22 Nov): it must answer exactly this request (share-envelope's binding
// check), the SIWE must be signed by the owner the supervisor named, every resource it grants must be the owner's,
// its audience must be this request's key, and it must end no later than the lifetime asked for.

import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { ApprovalRequesterState, CheckedApprovalResult, CreatedLink, Ed25519PrivateJwk, LinkRecord, LinkSigner, OpenKeyApprovalRequestV1 } from "@tinycloud/share-envelope/links";
import * as approvalLinks from "@tinycloud/share-envelope/links";
import { getAddress, verifyMessage } from "viem";
import { parseSiweMessage } from "viem/siwe";
import { DEFAULT_GRANT_MS, grantHours, MAX_GRANT_MS, MAX_WHY_CHARS, type SecretPush } from "./asks";
import type { GuardDeps } from "./fetch-guard";
import { isRecord } from "./guards";
import { MAIN_BOT_NAME, OWNER_DID } from "./owner";
import { type ApprovedSecret, DAILY_CALLS_PER_SECRET, DAILY_REPLY_BYTES_PER_SECRET, PLACEHOLDER, prepareCall, type PreparedCall, refusal, secretName, sendCall, sentence } from "./secret-call";
import { allowedMethods, knownSecret, type Method, READ_METHODS, SECRET_NAME, secretSites, writeMethods } from "./secret-catalog";
import { redactor, type Redactor } from "./secret-redact";
import type { GrantStore } from "./secret-store";
import { REQUEST_ID } from "./secret-store";
import { toolText, untrusted } from "./web";

/**
 * Longest grant the gateway asks for (TC-4601 split-secrets policy): seven days, OpenKey's cap on a grant that reaches
 * secrets. The approval screen starts at SUGGESTED_GRANT_SECONDS (or the hours Main asked for) and the owner picks the
 * length, never more than this. The request asks for no renewal lease: the decrypt half still covers the owner's whole
 * default network, which OpenKey and TinyCloud One never renew, and the gateway reads only within the signed end. The
 * same number the supervisor's store uses (asks.ts), so it is written once.
 */
export const MAX_GRANT_SECONDS = MAX_GRANT_MS / 1000;
/** What the approval screen offers first when Main named no length: one hour. */
export const SUGGESTED_GRANT_SECONDS = DEFAULT_GRANT_MS / 1000;
/** How long the owner has to open the link. */
export const LINK_MS = 24 * 3600 * 1000;
/** OpenKey keeps an approved result this long (APPROVAL_RESULT_RETENTION_SECONDS=600 in its production compose). */
const RESULT_RETENTION_MS = 600_000;
const SKEW_MS = 60_000;
/** How far a grant's length may run past the lifetime asked for. */
const LENGTH_SLACK_MS = 120_000;
const HEADER = /^[a-z0-9-]{1,64}$/;

export type GrantState = "pending" | "approved" | "declined" | "expired" | "failed" | "ended";
export type Outcome = { id: string; outcome: "approved"; until: number } | { id: string; outcome: "declined" | "expired" | "failed" };

/** What the supervisor asks for: name and sites as the owner approves them, the header the value goes in, `why` from Main. */
export interface SecretAsk {
  name: string;
  sites: string[];
  header: string;
  why: string;
  ownerDid: string;
  /** How long Main asked to use it, in whole hours; absent means SUGGESTED_GRANT_SECONDS. */
  hours?: number;
}

/** OpenKey's delegation, as `restoreSession` takes it. */
export interface GrantSession {
  delegationHeader: { Authorization: string };
  delegationCid: string;
  spaceId: string;
  jwk: Ed25519PrivateJwk;
  verificationMethod: string;
  address: string;
  chainId: number;
  siwe: string;
  signature: string;
  expiresAt: string;
}

/**
 * The approval request body. `requesterDid` is share-envelope 1.7.0's field for a link signed by a key other than the
 * grant's own: present, it equals `issuer` (the signer of the link) and `targetDid` stays the grant's fresh key. It is
 * left out when the signer is the grant's own key, which keeps those requests as they were.
 */
export type ApprovalRequest = OpenKeyApprovalRequestV1 & { requesterDid?: string };

/** One request's sealed record. Key material is dropped as soon as the request can no longer be used. */
interface GrantRecord {
  botId: string;
  ask: SecretAsk;
  /**
   * The methods the owner was asked to approve, fixed at ask time. A call may use only those still in the catalog:
   * a later widening never reaches this grant, a narrowing applies at once. Missing: GET and HEAD only.
   */
  methods?: Method[];
  state: GrantState;
  /** The outcome was given to the supervisor. */
  reported: boolean;
  approveUrl: string;
  linkExpiresAt: number;
  until?: number;
  calls: { day: string; count: number; bytes: number };
  keys?: {
    jwk: Ed25519PrivateJwk;
    relayPrivateKey: string;
    request: ApprovalRequest;
    requestId: string;
    bodyCid: string;
    record: ApprovalRequesterState["record"];
    ackId: string;
    /** OpenKey refused the stable requester's proof for this request, so it is loaded: its polls use the grant key. */
    grantKeyProof?: boolean;
    session?: GrantSession;
  };
}

export type ReadValue = { value: string } | "missing" | "unavailable";

/** Reads one secret with an approved delegation (secret-node.ts). `forget` drops anything cached for a request. */
export interface SecretReader {
  read(id: string, session: GrantSession, name: string): Promise<ReadValue>;
  forget(id: string): void;
}

export type ApprovalLinks = Pick<
  typeof approvalLinks,
  "createApprovalRequest" | "discoverApprovalResult" | "fetchApprovalResult" | "openRelayResult" | "checkApprovalResultBinding" | "ackApprovalResult" | "generateRelayKey" | "signerFromJwk" | "isApprovalClientError"
>;

export interface ApprovalOrigins {
  /** TinyCloud node the grant is for. */
  node: string;
  /** Links API that stores the request. */
  linksApi: string;
  /** Where the owner opens the link. */
  openkey: string;
  /** OpenKey API the result is collected from. */
  openkeyApi: string;
}

export interface SecretGrantDeps {
  store: GrantStore;
  reader: SecretReader;
  origins: ApprovalOrigins;
  links?: ApprovalLinks;
  now?: () => number;
  /**
   * Who signs the approval request. The default is the grant's own fresh key. The gateway injects one stable
   * TinyCloud One key (secret-start.ts, TC-3772), so OpenKey can say who asks. The grant's audience stays the fresh
   * key either way, so stopping a request deletes only that key.
   */
  requester?: (target: LinkSigner) => LinkSigner;
  /**
   * The private key of the stable requester, for the polls made up to the moment the owner opens the link: OpenKey checks those
   * against the link's issuer, which is the stable key. Once the request is loaded it checks them against the grant's
   * key, and every later call (fetch, acknowledge) is signed with that key too. Without it every call uses the grant's key.
   */
  requesterJwk?: Ed25519PrivateJwk;
}

export type AskResult = { approveUrl: string; expiresAt: string } | { refused: "invalid" | "conflict" | "unavailable" };

/** A call_with_secret answer for Main, and the one-word outcome the gateway logs (never the value or the call). */
export interface SecretCallOutcome {
  result: { content: Array<{ type: string; text: string }>; isError?: boolean };
  outcome: string;
}

export interface PreparedSecretCall {
  id: string;
  record: GrantRecord;
  prepared: PreparedCall;
  today: { day: string; count: number; bytes: number };
}

/**
 * The permissions a request asks for: one secret, decryption with the owner's default network (it opens a secret saved
 * before per-secret keys), and decryption with this secret's own key `secrets/<name lowercased>` (it opens one saved
 * with its own key; TC-3284). The name is checked against SECRET_NAME before it gets here. SCOPED has no key of its
 * own (`secrets/scoped` is the parent of every scoped key, and the SDK refuses that name), so it asks for none.
 */
export function secretPermissions(name: string, ownerDid: string): OpenKeyApprovalRequestV1["permissions"] {
  // OpenKey and the node name the network with the checksummed address, as Secret Manager does.
  const owner = `did:pkh:eip155:1:${getAddress(ownerDid.slice(ownerDid.lastIndexOf(":") + 1))}`;
  const permissions: OpenKeyApprovalRequestV1["permissions"] = [
    { service: "tinycloud.kv", space: "secrets", path: `vault/secrets/${name}`, actions: ["tinycloud.kv/get"] },
    { service: "tinycloud.encryption", space: "encryption", path: `urn:tinycloud:encryption:${owner}:default`, actions: ["tinycloud.encryption/decrypt"] },
  ];
  if (name !== "SCOPED") {
    permissions.push({ service: "tinycloud.encryption", space: "encryption", path: `urn:tinycloud:encryption:${owner}:default/secrets/${name.toLowerCase()}`, actions: ["tinycloud.encryption/decrypt"] });
  }
  return permissions;
}

/**
 * The supervisor's request body, checked. A known service's sites and header must be the catalog's own: the
 * supervisor sends them from the same table, and a mismatch means something sent what it shouldn't.
 */
export function parseAsk(input: unknown): SecretAsk | undefined {
  if (!isRecord(input)) return undefined;
  const { name, header, why, ownerDid } = input;
  if (typeof name !== "string" || !SECRET_NAME.test(name)) return undefined;
  const sites = secretSites(input.sites);
  if (!sites || typeof header !== "string" || !HEADER.test(header)) return undefined;
  const known = knownSecret(name);
  if (known && (header !== known.header.name || sites.length !== 1 || sites[0] !== known.site)) return undefined;
  if (typeof why !== "string" || why.length > MAX_WHY_CHARS) return undefined;
  if (typeof ownerDid !== "string" || !OWNER_DID.test(ownerDid)) return undefined;
  const hours = grantHours(input.hours);
  if (input.hours !== undefined && hours === undefined) return undefined;
  return { name, sites, header, why, ownerDid, ...(hours !== undefined ? { hours } : {}) };
}

/**
 * Checks an opened, bound result against the owner the supervisor named and the key this request made. Returns the
 * session to keep, or throws a message naming the check that failed (never a value).
 */
export async function verifiedGrant(checked: CheckedApprovalResult, expected: { ownerDid: string; targetDid: string; jwk: Ed25519PrivateJwk; maxSeconds: number; now: number }): Promise<GrantSession> {
  const d = checked.delegation;
  const header = isRecord(d.delegationHeader) ? d.delegationHeader.Authorization : undefined;
  const fields = [d.siwe, d.signature, d.delegationCid, d.spaceId, d.address, d.verificationMethod, header];
  if (!fields.every(field => typeof field === "string" && field !== "") || d.chainId !== 1) throw new Error("the delegation is incomplete");
  const address = (d.address as string).toLowerCase();
  const owner = expected.ownerDid.toLowerCase();
  if (`did:pkh:eip155:1:${address}` !== owner || checked.ownerDid.toLowerCase() !== owner) throw new Error("the result names another owner");

  const siwe = parseSiweMessage(d.siwe as string);
  if (siwe.address?.toLowerCase() !== address || siwe.chainId !== 1) throw new Error("the signed message names another account");
  if (!(await verifyMessage({ address: getAddress(address), message: d.siwe as string, signature: d.signature as `0x${string}` }).catch(() => false))) {
    throw new Error("the signed message is not the owner's signature");
  }
  // Its audience is this request's key and nobody else.
  if (siwe.uri?.split("#")[0] !== expected.targetDid || (d.verificationMethod as string).split("#")[0] !== expected.targetDid) {
    throw new Error("the grant is for another key");
  }
  const issued = siwe.issuedAt?.getTime();
  const expires = siwe.expirationTime?.getTime();
  if (issued === undefined || expires === undefined || new Date(expires).toISOString() !== checked.delegationExpiresAt) throw new Error("the grant's expiry doesn't match");
  // The length is one hour plus a little: OpenKey signs the issue time when the request is prepared and the expiry when
  // the approval page renders, so a real hour-long grant came back 6.9 s over. Only the length gets this slack.
  if (expires - issued > expected.maxSeconds * 1000 + LENGTH_SLACK_MS || expires <= expected.now) throw new Error("the grant is longer than asked or already over");

  // Every resource it grants, and the space it opens, must be the owner's own.
  const space = `tinycloud:pkh:eip155:1:${address}:`;
  const network = `urn:tinycloud:encryption:${owner}:`;
  const owned = (resource: string) => resource.toLowerCase().startsWith(space) || resource.toLowerCase().startsWith(network);
  if (!(d.spaceId as string).toLowerCase().startsWith(space)) throw new Error("the grant opens another owner's space");
  const resources = siwe.resources ?? [];
  if (resources.length === 0) throw new Error("the grant names no resource");
  for (const resource of resources) {
    if (!resource.startsWith("urn:recap:")) {
      if (!owned(resource)) throw new Error("the grant names another owner's resource");
      continue;
    }
    let recap: unknown;
    try {
      recap = JSON.parse(Buffer.from(resource.slice("urn:recap:".length), "base64url").toString("utf8"));
    } catch {
      throw new Error("the grant's capabilities don't parse");
    }
    if (!isRecord(recap) || !isRecord(recap.att) || !Object.keys(recap.att).every(owned)) throw new Error("the grant names another owner's resource");
  }
  return {
    delegationHeader: { Authorization: header as string },
    delegationCid: d.delegationCid as string,
    spaceId: d.spaceId as string,
    jwk: expected.jwk,
    verificationMethod: d.verificationMethod as string,
    address: d.address as string,
    chainId: 1,
    siwe: d.siwe as string,
    signature: d.signature as string,
    expiresAt: checked.delegationExpiresAt,
  };
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Backoff schedule for pending secret approval polling: 5s -> 10s -> 30s (capped), reset immediately on change. */
export const SECRET_POLL_BACKOFF_MS = [5_000, 10_000, 30_000] as const;

export interface SecretPollTimer {
  unref?(): unknown;
}

export interface SecretPollLoopOptions {
  intervalsMs?: readonly number[];
  setTimer?: (callback: () => void, ms: number) => SecretPollTimer;
  clearTimer?: (handle: SecretPollTimer) => void;
}

export interface SecretPollLoop {
  reset(): void;
  stop(): void;
  currentDelayMs(): number;
}

/**
 * Schedules `grants.poll()` with capped exponential backoff (`5s -> 10s -> 30s`).
 * Any state transition reported by `grants.onChange()` (new ask, resolution, decline,
 * expiry, end, or removal) resets the delay immediately back to the first interval.
 */
export function startSecretPollLoop(
  grants: Pick<SecretGrants, "poll" | "onChange">,
  options: SecretPollLoopOptions = {},
): SecretPollLoop {
  const intervals = options.intervalsMs && options.intervalsMs.length > 0 ? options.intervalsMs : SECRET_POLL_BACKOFF_MS;
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let step = 0;
  let running = false;
  let stopped = false;
  let changedDuringTick = false;
  let timer: SecretPollTimer | undefined;

  const schedule = (delayMs: number) => {
    if (timer !== undefined) clearTimer(timer);
    if (stopped) { timer = undefined; return; }
    timer = setTimer(() => { void tick(); }, delayMs);
    timer.unref?.();
  };

  const reset = () => {
    if (stopped) return;
    step = 0;
    if (running) {
      changedDuringTick = true;
      return;
    }
    schedule(intervals[0]!);
  };

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    changedDuringTick = false;
    timer = undefined;
    try {
      await grants.poll();
    } catch {
      // Guard both synchronous throws and rejected promises so the loop stays scheduled.
    } finally {
      running = false;
      if (!stopped) {
        step = changedDuringTick ? 0 : Math.min(step + 1, intervals.length - 1);
        schedule(intervals[step]!);
      }
    }
  };

  const unsubscribe = grants.onChange(reset);
  schedule(intervals[0]!);

  return {
    reset,
    stop: () => {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
    currentDelayMs: () => intervals[step]!,
  };
}

export class SecretGrants {
  readonly #records = new Map<string, GrantRecord>();
  readonly #store: GrantStore;
  readonly #reader: SecretReader;
  readonly #origins: ApprovalOrigins;
  readonly #links: ApprovalLinks;
  readonly #now: () => number;
  readonly #requester: (target: LinkSigner) => LinkSigner;
  readonly #requesterJwk: Ed25519PrivateJwk | undefined;
  readonly #requesterDid: string | undefined;
  /** Bots with a call_with_secret call running: one at a time each. */
  readonly #calling = new Set<string>();
  /** In-memory redactors for secrets already read during this process; never triggers a vault fetch/decrypt. */
  readonly #redactors = new Map<string, Map<string, Redactor>>();
  readonly #changeListeners = new Set<() => void>();
  #polling = false;

  /** Notified whenever a request is created, resolves, settles, or is removed. */
  onChange(listener: () => void): () => void {
    this.#changeListeners.add(listener);
    return () => { this.#changeListeners.delete(listener); };
  }

  #notifyChange(): void {
    for (const listener of this.#changeListeners) listener();
  }

  constructor(deps: SecretGrantDeps) {
    this.#store = deps.store;
    this.#reader = deps.reader;
    this.#origins = deps.origins;
    this.#links = deps.links ?? approvalLinks;
    this.#now = deps.now ?? Date.now;
    this.#requester = deps.requester ?? (target => target);
    this.#requesterJwk = deps.requesterJwk;
    this.#requesterDid = deps.requesterJwk ? this.#links.signerFromJwk(deps.requesterJwk).did : undefined;
    for (const entry of this.#store.load()) {
      const record = entry.record as GrantRecord | undefined;
      // A record that no longer opens (the app id, and so the key, changed) can't be used: it ends as failed.
      if (!isRecord(record) || record.botId !== entry.botId) {
        this.#records.set(entry.id, { botId: entry.botId, ask: { name: "", sites: [], header: "", why: "", ownerDid: "" }, state: "failed", reported: false, approveUrl: "", linkExpiresAt: 0, calls: { day: "", count: 0, bytes: 0 } });
        continue;
      }
      this.#records.set(entry.id, record);
    }
  }

  /** Opens a request, or returns the same link while the same request is still open. */
  async ask(botId: string, id: string, ask: SecretAsk): Promise<AskResult> {
    if (!REQUEST_ID.test(id)) return { refused: "invalid" };
    const now = this.#now();
    const open = this.#records.get(id);
    if (open) {
      if (open.botId === botId && open.state === "pending" && open.linkExpiresAt > now && open.ask.name === ask.name) {
        return { approveUrl: open.approveUrl, expiresAt: new Date(open.linkExpiresAt).toISOString() };
      }
      return { refused: "conflict" };
    }
    const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as Ed25519PrivateJwk;
    const target = this.#links.signerFromJwk(jwk);
    const requester = this.#requester(target);
    const relay = this.#links.generateRelayKey();
    const service = knownSecret(ask.name)?.service;
    const where = service ? `${service} (${ask.sites.join(", ")})` : ask.sites.join(", ");
    const methods = [...allowedMethods(ask.name)];
    // Monica's words, the same as the secret card's, so the owner sees writes in both places they decide.
    const writes = service && writeMethods(ask.name).length > 0 ? ` ${MAIN_BOT_NAME} can also send data to ${service} with it, which may cost money or change things there.` : "";
    const request: ApprovalRequest = {
      issuer: requester.did,
      ...(requester.did === target.did ? {} : { requesterDid: requester.did }),
      requestVersion: 1,
      targetDid: target.did,
      targetPublicJwk: { kty: "OKP", crv: "Ed25519", x: jwk.x },
      nodeOrigin: this.#origins.node,
      permissions: secretPermissions(ask.name, ask.ownerDid),
      reason: `Use ${ask.name} with ${where}. ${ask.why}${writes}`.trim(),
      grantLifetimeSeconds: MAX_GRANT_SECONDS,
      suggestedLifetimeSeconds: ask.hours !== undefined ? ask.hours * 3600 : SUGGESTED_GRANT_SECONDS,
      resultEncryptionPublicJwk: relay.publicJwk,
    };
    let created: CreatedLink & { record: LinkRecord };
    try {
      created = await this.#links.createApprovalRequest({
        request, issuerKey: requester, apiOrigin: this.#origins.linksApi, openkeyOrigin: this.#origins.openkey, expiresAt: new Date(now + LINK_MS), now,
      });
    } catch {
      return { refused: "unavailable" };
    }
    // A link this gateway made: it may answer it only after a concurrent ask for the same id lost the race.
    if (this.#records.has(id)) return { refused: "conflict" };
    const linkExpiresAt = Date.parse(created.expiresAt);
    const record: GrantRecord = {
      botId, ask, methods, state: "pending", reported: false, approveUrl: created.link, linkExpiresAt, calls: { day: "", count: 0, bytes: 0 },
      keys: { jwk, relayPrivateKey: relay.privateKey, request, requestId: created.id, bodyCid: created.bodyCid, record: { header: created.record.header, signature: created.record.signature }, ackId: randomUUID() },
    };
    try {
      this.#store.save(id, botId, record);
    } catch {
      return { refused: "unavailable" };
    }
    this.#records.set(id, record);
    this.#notifyChange();
    return { approveUrl: created.link, expiresAt: new Date(linkExpiresAt).toISOString() };
  }

  /** One pass over open requests: collects approvals, notices declines and expiries, ends access that ran out. */
  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      for (const [id, record] of [...this.#records]) {
        if (record.state === "pending") await this.#collect(id, record);
        else if (record.state === "approved" && (record.until ?? 0) <= this.#now()) this.#settle(id, record, "ended");
      }
    } finally {
      this.#polling = false;
    }
  }

  /** Outcomes not yet given to the supervisor for this bot. Each is given once. */
  drain(botId: string): Outcome[] {
    const outcomes: Outcome[] = [];
    for (const [id, record] of this.#records) {
      if (record.botId !== botId || record.reported) continue;
      if (record.state === "approved") outcomes.push({ id, outcome: "approved", until: record.until! });
      else if (record.state === "declined" || record.state === "expired" || record.state === "failed") outcomes.push({ id, outcome: record.state });
      else continue;
      record.reported = true;
      this.#save(id, record);
    }
    return outcomes;
  }

  /** Stop now, decline, expiry, the end of access, a retry: the key and the delegation go, on disk and in memory. */
  remove(botId: string, id: string): boolean {
    const record = this.#records.get(id);
    if (!record || record.botId !== botId) return false;
    this.#store.remove(id);
    this.#records.delete(id);
    this.#reader.forget(id);
    this.#forgetRedactor(botId, id);
    this.#notifyChange();
    return true;
  }

  /** Account erase: every request of the bot goes, keys and sealed file with it. Throws if a file cannot be removed. */
  removeBot(botId: string): void {
    for (const [id, record] of [...this.#records]) if (record.botId === botId) this.remove(botId, id);
  }

  #rememberRedactor(botId: string, id: string, value: string): void {
    let byGrant = this.#redactors.get(botId);
    if (!byGrant) this.#redactors.set(botId, (byGrant = new Map()));
    byGrant.set(id, redactor(value));
  }

  #forgetRedactor(botId: string, id: string): void {
    const byGrant = this.#redactors.get(botId);
    if (!byGrant) return;
    byGrant.delete(id);
    if (byGrant.size === 0) this.#redactors.delete(botId);
  }

  /**
   * Checks whether `text` contains `{{secret}}` or matches any in-memory redactor already populated for `botId`
   * during this gateway process. Never fetches or decrypts any secret from the vault.
   */
  hasSecretInText(botId: string, text: string): boolean {
    if (text.includes(PLACEHOLDER)) return true;
    const byGrant = this.#redactors.get(botId);
    if (!byGrant) return false;
    for (const active of byGrant.values()) {
      if (active.redact(text) !== text) return true;
    }
    return false;
  }

  /**
   * Validates one call_with_secret call without reading any secret or touching the network.
   * When `expectedSecretId` is given, binds strictly to that grant id rather than any newer grant with the same name.
   * Returns either a refusal outcome or a prepared call ready to execute or hold for owner confirmation.
   */
  prepareForBot(
    botId: string,
    args: Record<string, unknown>,
    pushed: readonly SecretPush[] = [],
    expectedSecretId?: string,
  ): { ok: true; ready: PreparedSecretCall } | { ok: false; refused: SecretCallOutcome } {
    const name = secretName(args);
    if (!name) return { ok: false, refused: { result: refusal("invalid"), outcome: "invalid" } };
    let found: [string, GrantRecord] | undefined;
    if (expectedSecretId !== undefined) {
      const exact = this.#records.get(expectedSecretId);
      if (!exact || exact.botId !== botId || exact.ask.name !== name) {
        return { ok: false, refused: { result: refusal("notAsked", { name }), outcome: "grant_mismatch" } };
      }
      found = [expectedSecretId, exact];
    } else {
      found = this.#forName(botId, name);
    }
    const now = this.#now();
    if (!found) {
      const listed = pushed.find(secret => secret.name === name);
      if (listed?.state === "pending") return { ok: false, refused: { result: refusal("pending", { name }), outcome: "pending" } };
      if (listed?.state === "ended" && listed.until !== undefined) return { ok: false, refused: { result: refusal("ended", { name, until: listed.until }), outcome: "ended" } };
      return { ok: false, refused: { result: refusal("notAsked", { name }), outcome: "not_asked" } };
    }
    const [id, record] = found;
    // The supervisor's word is final once it has one: Stop now holds even before its DELETE reaches this gateway.
    const told = pushed.find(secret => secret.id === id)?.state;
    if (told === "ended") return { ok: false, refused: { result: refusal("ended", { name, until: record.until }), outcome: "ended" } };
    if (told !== undefined && told !== "pending" && told !== "approved") return { ok: false, refused: { result: refusal("notAsked", { name }), outcome: "not_asked" } };
    if (record.state === "pending") return { ok: false, refused: { result: refusal("pending", { name }), outcome: "pending" } };
    if (record.state === "ended" || (record.state === "approved" && (record.until ?? 0) <= now)) {
      return { ok: false, refused: { result: refusal("ended", { name, until: record.until }), outcome: "ended" } };
    }
    if (record.state !== "approved" || !record.keys?.session) return { ok: false, refused: { result: refusal("notAsked", { name }), outcome: "not_asked" } };
    // What the owner approved, less anything the catalog has since taken away.
    const current = allowedMethods(name);
    const methods = (record.methods ?? READ_METHODS).filter(method => current.includes(method));
    const secret: ApprovedSecret = { name, sites: record.ask.sites, header: record.ask.header, methods, until: record.until! };
    const prepared = prepareCall(args, secret);
    if ("refused" in prepared) {
      return { ok: false, refused: { result: refusal(prepared.refused, { name, sites: secret.sites, header: secret.header, methods: secret.methods }), outcome: `refused_${prepared.refused}` } };
    }
    const day = utcDay(now);
    const today = record.calls.day === day ? record.calls : { day, count: 0, bytes: 0 };
    if (today.count >= DAILY_CALLS_PER_SECRET || today.bytes >= DAILY_REPLY_BYTES_PER_SECRET) {
      return { ok: false, refused: { result: refusal("daily", { name }), outcome: "daily" } };
    }
    return { ok: true, ready: { id, record, prepared, today } };
  }

  /** Executes a validated PreparedSecretCall once. */
  async executePrepared(botId: string, ready: PreparedSecretCall, net: GuardDeps): Promise<SecretCallOutcome> {
    const { id, record, prepared, today } = ready;
    const name = prepared.secret.name;
    if (!record.keys?.session) return { result: refusal("notAsked", { name }), outcome: "not_asked" };
    if (this.#calling.has(botId)) return { result: refusal("busy"), outcome: "busy" };
    this.#calling.add(botId);
    try {
      const read = await this.#reader.read(id, record.keys.session, name);
      if (read === "missing") return { result: refusal("missing", { name }), outcome: "missing" };
      if (read === "unavailable") return { result: refusal("unavailable", { name }), outcome: "unavailable" };
      // A request removed while its value was being read (an account erase) makes no call and keeps nothing in memory.
      if (this.#records.get(id) !== record) return { result: refusal("notAsked", { name }), outcome: "not_asked" };
      this.#rememberRedactor(botId, id, read.value);
      // Counted before the call: a call that fails or times out was still made with the value.
      record.calls = { ...today, count: today.count + 1 };
      if (!this.#save(id, record)) return { result: refusal("unavailable", { name }), outcome: "store" };
      const sent = await sendCall(prepared, read.value, net);
      if (sent.bytes > 0) {
        record.calls = { ...record.calls, bytes: record.calls.bytes + sent.bytes };
        this.#save(id, record); // a lost byte count only lets a day's cap run a little late
      }
      const host = prepared.url.hostname;
      if (sent.ok) return { result: toolText(sent.text), outcome: "ok" };
      if (sent.reason === "value") return { result: refusal("unavailable", { name }), outcome: "bad_value" };
      if (sent.reason === "redirect") {
        const notice = sentence("redirect", { host });
        const text = sent.address ? `${notice}\n${untrusted("service response", sent.address)}` : notice;
        return { result: toolText(text, true), outcome: "redirect" };
      }
      return { result: refusal("failed", { host, reason: sent.reason }), outcome: "call_failed" };
    } finally {
      this.#calling.delete(botId);
    }
  }

  /**
   * One call_with_secret call. `pushed` is the supervisor's list for the bot, which knows of requests the gateway
   * hasn't been sent yet. Returns the tool result and a one-word outcome to log; neither ever holds the value, the
   * call's address, headers or body.
   */
  async call(
    botId: string,
    args: Record<string, unknown>,
    net: GuardDeps,
    pushed: readonly SecretPush[] = [],
    expectedSecretId?: string,
  ): Promise<SecretCallOutcome> {
    const check = this.prepareForBot(botId, args, pushed, expectedSecretId);
    if (!check.ok) return check.refused;
    return this.executePrepared(botId, check.ready, net);
  }

  /** The request that answers for this name: one that is approved first, then one waiting, then the latest other. */
  #forName(botId: string, name: string): [string, GrantRecord] | undefined {
    const rank: Record<GrantState, number> = { approved: 5, pending: 4, ended: 3, expired: 2, declined: 2, failed: 1 };
    let best: [string, GrantRecord] | undefined;
    for (const entry of this.#records) {
      const record = entry[1];
      if (record.botId !== botId || record.ask.name !== name) continue;
      if (!best || rank[record.state] > rank[best[1].state] || (rank[record.state] === rank[best[1].state] && (record.until ?? 0) > (best[1].until ?? 0))) best = entry;
    }
    return best;
  }

  /** Saves a request this object still holds: one removed meanwhile (an account erase) is never written back. */
  #save(id: string, record: GrantRecord): boolean {
    if (this.#records.get(id) !== record) return false;
    try {
      this.#store.save(id, record.botId, record);
      return true;
    } catch {
      return false;
    }
  }

  /** A request that can no longer be used keeps its name, sites and end for answers; its keys go now. */
  #settle(id: string, record: GrantRecord, state: Exclude<GrantState, "pending" | "approved">): void {
    record.state = state;
    record.keys = undefined;
    this.#reader.forget(id);
    this.#forgetRedactor(record.botId, id);
    this.#save(id, record);
    this.#notifyChange();
  }

  /**
   * One poll. Until the owner opens the link OpenKey checks the proof against the link's issuer (the stable
   * requester); after, against the grant's key. The gateway can't see which it is, so it signs with the stable key
   * first, and when OpenKey refuses that proof it asks once more with the grant's key and keeps using that key for the
   * request. A refusal of both ends the request as any refused poll does. Only this call uses the stable key.
   */
  async #discover(id: string, record: GrantRecord, keys: NonNullable<GrantRecord["keys"]>, state: ApprovalRequesterState): ReturnType<typeof approvalLinks.discoverApprovalResult> {
    const stable = this.#requesterJwk && keys.request.requesterDid === this.#requesterDid && !keys.grantKeyProof ? this.#requesterJwk : undefined;
    if (!stable) return this.#links.discoverApprovalResult(state);
    try {
      return await this.#links.discoverApprovalResult({ ...state, signingKey: stable });
    } catch (error) {
      if (!this.#links.isApprovalClientError(error) || error.code !== "request_binding") throw error;
    }
    const found = await this.#links.discoverApprovalResult(state);
    keys.grantKeyProof = true;
    this.#save(id, record); // lost only costs one more refused poll after a restart
    this.#notifyChange();
    return found;
  }

  async #collect(id: string, record: GrantRecord): Promise<void> {
    const keys = record.keys;
    const now = this.#now();
    if (!keys) return this.#settle(id, record, "failed");
    // Past the link's end and OpenKey's retention, no approval can exist any more.
    if (now >= record.linkExpiresAt + RESULT_RETENTION_MS + SKEW_MS) return this.#settle(id, record, "expired");
    const state: ApprovalRequesterState = { requestId: keys.requestId, bodyCid: keys.bodyCid, record: keys.record, apiOrigin: this.#origins.openkeyApi, signingKey: keys.jwk };
    let resultRef: string;
    let session: GrantSession;
    try {
      const found = await this.#discover(id, record, keys, state);
      if (found.status === "pending") return;
      resultRef = found.resultRef;
      const envelope = await this.#links.fetchApprovalResult(state, found);
      const opened = await this.#links.openRelayResult(envelope, keys.requestId, keys.relayPrivateKey);
      const checked = this.#links.checkApprovalResultBinding(opened, { requestId: keys.requestId, bodyCid: keys.bodyCid, request: keys.request, now });
      session = await verifiedGrant(checked, { ownerDid: record.ask.ownerDid, targetDid: keys.request.targetDid, jwk: keys.jwk, maxSeconds: keys.request.grantLifetimeSeconds, now });
    } catch (error) {
      if (this.#links.isApprovalClientError(error)) {
        if (error.code === "network" || error.code === "unavailable") return; // asked again next pass
        // OpenKey answers a denied request as an expired one (410); before the link's own end, it was a decline.
        if (error.code === "request_expired") return this.#settle(id, record, now < record.linkExpiresAt - SKEW_MS ? "declined" : "expired");
        if (error.code === "not_found") return this.#settle(id, record, "expired");
      }
      console.log(JSON.stringify({ gateway: "secret", bot: record.botId.slice(0, 12), outcome: "result_refused", code: this.#links.isApprovalClientError(error) ? error.code : "check" }));
      return this.#settle(id, record, "failed");
    }
    record.state = "approved";
    record.until = Date.parse(session.expiresAt);
    keys.session = session;
    if (!this.#save(id, record)) {
      // Not kept, so not acknowledged: OpenKey still holds the result and the next pass collects it again.
      record.state = "pending";
      record.until = undefined;
      keys.session = undefined;
      return;
    }
    this.#notifyChange();
    await this.#links.ackApprovalResult(state, resultRef, keys.ackId).catch(() => undefined); // OpenKey drops it in 10 minutes anyway
  }
}
