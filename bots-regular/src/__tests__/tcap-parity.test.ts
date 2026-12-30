import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore } from "../../../bots/src/asks";
import { BotManager, type SandboxLauncher } from "../../../bots/src/bot";
import { botLayout } from "../../../bots/src/layout";
import { OwnerManifests } from "../../../bots/src/manifest";
import { botIdFor } from "../../../bots/src/owner";
import { INTERNAL_SYSTEM_OWNER, TCAP_CAPABILITIES_PATH } from "../../../bots/src/server";
import { signedCallHeader } from "../../../bots/src/signed-call";
import { computeAskTermsOf, isTcapRuntimeDescriptor, TCAP_VERSION } from "../../../bots/src/tcap/index";
import { regularApp } from "../app";

const SECRET = "r".repeat(64);
const OWNER_DID = `did:pkh:eip155:1:0x${"aa".repeat(20)}`;
const ASK_ID = "1234567890abcdef12345678";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bots-regular-tcap-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function makeService(extra: Parameters<typeof regularApp>[0]["stateHandler"] = undefined) {
  const roots = { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") };
  const manifest = new OwnerManifests(join(root, "owners"));
  const launcher: SandboxLauncher = { hasState: () => false, leftover: () => false, launch: async () => { throw new Error("unused"); } };
  const bots = new BotManager(launcher, roots, { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 }, 1);
  const app = regularApp({
    secret: SECRET,
    accounts: new Set([OWNER_DID.slice(-42)]),
    bots,
    manifest,
    ...(extra ? { stateHandler: extra } : {}),
  });
  return { app, roots };
}

describe("bots-regular TCAP v1 parity", () => {
  test("signed GET /v1/tcap/capabilities reports honest non-TEE gke-sandbox descriptor and rejects private/legacy auth", async () => {
    const { app } = makeService();

    // Private-environment signature is rejected on regularApp.
    const privateSig = signedCallHeader(SECRET, {
      direction: "to-service", environment: "private", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    expect((await app(new Request(`http://bots.internal${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: privateSig } }))).status).toBe(401);

    // Legacy bearer is rejected.
    expect((await app(new Request(`http://bots.internal${TCAP_CAPABILITIES_PATH}`, {
      headers: { authorization: `Bearer ${SECRET}`, "x-tinycloud-owner": OWNER_DID },
    }))).status).toBe(401);

    // Valid regular-environment signed call returns exact honest non-TEE descriptor.
    const regularSig = signedCallHeader(SECRET, {
      direction: "to-service", environment: "regular", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    const res = await app(new Request(`http://bots.internal${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: regularSig } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const descriptor = await res.json();
    expect(isTcapRuntimeDescriptor(descriptor)).toBe(true);
    expect(descriptor).toEqual({
      tcapVersion: TCAP_VERSION,
      runtime: "gke-sandbox",
      environment: "regular",
      teeHost: false,
      privacyRegime: "byo-cloud",
      capabilities: {
        exactTerms: true,
        sovereignState: false,
        cardInvariants: false,
        reportCards: false,
        backgroundWakes: true,
      },
    });
  });

  test("regularApp passes through optional stateHandler and advertises sovereignState capability", async () => {
    const seen: string[] = [];
    const { app } = makeService(({ key, subpath }) => {
      seen.push(`${key}:${subpath}`);
      return Response.json({ ok: true });
    });

    const capAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "regular", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    const cap = await (await app(new Request(`http://bots.internal${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: capAuth } }))).json() as { capabilities: { sovereignState: boolean } };
    expect(cap.capabilities.sovereignState).toBe(true);

    const statePath = "/v1/bots/main/state/pending";
    const stateAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "regular", owner: OWNER_DID, bot: "main", method: "GET", path: statePath,
    });
    const stateRes = await app(new Request(`http://bots.internal${statePath}`, { headers: { authorization: stateAuth } }));
    expect(stateRes.status).toBe(200);
    expect(seen).toEqual(["main:/pending"]);
  });

  test("enforces ask termsOf identically to bots/: stale termsOf returns 409 terms_changed, matching succeeds", async () => {
    const { app, roots } = makeService();
    const askedAt = Date.parse("2026-12-30T12:00:00.000Z");
    const store = new AskStore(botLayout(botIdFor(OWNER_DID), roots), () => askedAt);
    store.ingest([{ id: ASK_ID, question: "Use GKE pool A?", choices: ["Yes", "No"], askedAt, outside: false }]);

    const call = (method: string, path: string, payload?: unknown) => {
      const body = payload === undefined ? undefined : JSON.stringify(payload);
      const authorization = signedCallHeader(SECRET, {
        direction: "to-service", environment: "regular", owner: OWNER_DID, bot: "main", method, path, body,
      });
      return app(new Request(`http://bots.internal${path}`, {
        method,
        headers: { authorization, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
      }));
    };

    const listRes = await call("GET", "/v1/bots/main/requests");
    expect(listRes.status).toBe(200);
    const { requests } = await listRes.json() as { requests: Array<{ id: string; state: string; termsOf?: string; expiresAt: string }> };
    expect(requests).toHaveLength(1);
    const expectedTerms = computeAskTermsOf({
      id: ASK_ID,
      question: "Use GKE pool A?",
      choices: ["Yes", "No"],
      outside: false,
      expiresAt: requests[0]!.expiresAt,
    });
    expect(requests[0]!.termsOf).toBe(expectedTerms);

    // Stale termsOf -> 409 terms_changed without state mutation
    const staleRes = await call("POST", `/v1/bots/main/requests/${ASK_ID}/answer`, {
      decision: "answer",
      choice: 0,
      termsOf: "f".repeat(64),
    });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toEqual({ error: "terms_changed" });
    expect(((await (await call("GET", "/v1/bots/main/requests")).json()) as { requests: Array<{ state: string }> }).requests[0]!.state).toBe("pending");

    // Matching termsOf -> 200 answered
    const okRes = await call("POST", `/v1/bots/main/requests/${ASK_ID}/answer`, {
      decision: "answer",
      choice: 0,
      termsOf: expectedTerms,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ id: ASK_ID, state: "answered", answer: "Yes" });
  });
});
