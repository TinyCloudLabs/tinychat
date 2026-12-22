import { describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  createPeerVoiceprintInvite,
  formatVoiceprintShareMessage,
  loadActiveVoiceprintDelegations,
  OpenKeyAuthRequiredError,
  parseBiometricConsentCallbackObject,
  pollPendingVoiceprintInvites,
  saveVoiceprintDelegation,
  voiceprintDelegationKey,
  voiceprintPendingInviteKey,
} from "./voiceprintDelegationStore";

const nowMs = Date.parse("2026-12-10T00:00:00Z");
const linkId = "bcl_peer_123";
const expiresAt = "2026-12-17T00:00:00Z";
const created = { linkId, path: `/a/${linkId}`, consentLinkPath: `/biometrics/consent-link/${linkId}`, expiresAt };
const callback = {
  linkId,
  delegationCid: "bafkreipeer123",
  ownerDid: "did:test:peer",
  optionalDisplayName: "Zoë",
  biometricOnly: true,
  purpose: "voiceprint_peer_match",
  expiresAt: "2027-03-10T00:00:00Z",
};
const grantKey = voiceprintDelegationKey(callback.delegationCid);
const pendingKey = voiceprintPendingInviteKey(linkId);

function consentSpace() {
  const values = new Map<string, string>();
  const kv = {
    async get(key: string) { return { ok: values.has(key), data: { data: values.get(key) } }; },
    async put(key: string, value: string) { values.set(key, value); return { ok: true }; },
    async delete(key: string) { return { ok: values.delete(key) }; },
    async list({ path }: { path: string }) {
      return { ok: true, data: { keys: [...values.keys()].filter((key) => key.startsWith(path)) } };
    },
  };
  const tcw = { did: "did:test:requester", kv } as unknown as TinyCloudWeb;
  const requests: { url: string; init: RequestInit }[] = [];
  const replies: Response[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected ${init.method} ${url}`);
    return reply;
  }) as unknown as typeof fetch;
  const options = {
    tcw, nowMs, fetchImpl,
    getAuthToken: async () => "access-token",
    openkeyApiUrl: "https://api.openkey.so/",
    openkeyWebUrl: "https://openkey.so/",
    requesterName: "Roman",
    recipientName: "Sam",
  };
  return { options, values, requests, replies, kv };
}

describe("OpenKey peer consent", () => {
  test("creates a strict match-only link, polls and acknowledges using bearer auth without cookies", async () => {
    const { options, values, requests, replies } = consentSpace();
    replies.push(
      Response.json(created, { status: 201 }),
      Response.json({ status: "pending", linkId, expiresAt }),
      Response.json({ status: "approved", linkId, callback: { ...callback, delegation: "signed-grant" } }),
      Response.json({ consumed: true, linkId }),
    );
    const invite = await createPeerVoiceprintInvite(options);
    expect(invite.shareUrl).toBe(`https://openkey.so/a/${linkId}`);
    const message = formatVoiceprintShareMessage(invite.shareUrl, invite.recipientHint);
    expect(message).toContain("https://voiceprints.tinycloud.xyz");
    expect(message).toContain(invite.shareUrl);
    expect(JSON.parse(values.get(pendingKey)!)).toEqual(invite);
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 1, claimed: 0, cleared: 0 });
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 0, claimed: 1, cleared: 0 });

    const root = "https://api.openkey.so/api/biometrics/consent-links";
    const result = `${root}/${linkId}/result`;
    expect(requests.map(({ url, init }) => [init.method, url])).toEqual([
      ["POST", root], ["GET", result], ["GET", result], ["DELETE", result],
    ]);
    for (const { init } of requests) {
      expect(init.credentials).toBe("omit");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer access-token");
    }
    const { init } = requests[0]!;
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      schema: "tinycloud.biometrics.consent-link/request/v1",
      requesterDid: options.tcw.did,
      requesterName: "Roman",
      recipientName: "Sam",
      requesterLegalEntity: "TinyCloud Labs Inc.",
      purpose: "voiceprint_peer_match",
      processingSurface: "attested_tee",
      scopePreset: "recurring_calls",
      capability: { space: "biometrics", path: "biometrics/voiceprint/v1", actions: ["tinycloud.biometrics.voiceprint/match"] },
      displayNameOnly: true,
      noAppInstall: true,
      biometricOnly: true,
    });
    expect([...values.keys()]).toEqual([grantKey]);
    expect(JSON.parse(values.get(grantKey)!)).toEqual({
      schema: "tinycloud.tinychat.voiceprint-delegation/v1",
      delegateId: callback.delegationCid,
      displayName: callback.optionalDisplayName,
      ownerDid: callback.ownerDid,
      expiresAt: callback.expiresAt,
      savedAt: expect.any(String),
    });
  });

  test("requires auth only for live requests and keeps unclaimed links on auth failures", async () => {
    const { options, values, requests, replies } = consentSpace();
    let tokenRequests = 0;
    const disconnected = { ...options, getAuthToken: async () => { tokenRequests++; return null; } };
    expect(await pollPendingVoiceprintInvites(disconnected)).toEqual({ pending: 0, claimed: 0, cleared: 0 });
    expect(tokenRequests).toBe(0);
    await expect(createPeerVoiceprintInvite(disconnected)).rejects.toBeInstanceOf(OpenKeyAuthRequiredError);
    expect(requests).toHaveLength(0);
    replies.push(Response.json(created), new Response(null, { status: 401 }),
      Response.json({ error: "terms_required", terms_url: "https://openkey.so/terms" }, { status: 403 }),
      Response.json({ error: "not_found" }, { status: 404 }));
    await createPeerVoiceprintInvite(options);
    await expect(pollPendingVoiceprintInvites(disconnected)).rejects.toBeInstanceOf(OpenKeyAuthRequiredError);
    expect(requests).toHaveLength(1);
    await expect(pollPendingVoiceprintInvites(options)).rejects.toMatchObject({ status: 401 });
    await expect(pollPendingVoiceprintInvites(options)).rejects.toMatchObject({ status: 403, termsUrl: "https://openkey.so/terms" });
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 1, claimed: 0, cleared: 0 });
    expect([...values.keys()]).toEqual([pendingKey]);
  });

  test("never consumes mismatched or unpersisted approvals; accepts a CID without a signed grant or a template", async () => {
    const { options, values, requests, replies, kv } = consentSpace();
    const approved = { linkId, status: "approved", callback: { ...callback, optionalDisplayName: null } };
    replies.push(Response.json(created),
      Response.json({ ...approved, linkId: "bcl_other" }),
      Response.json({ ...approved, callback: { ...callback, linkId: "bcl_other" } }),
      Response.json(approved), Response.json(approved), Response.json({ consumed: true, linkId }));
    await createPeerVoiceprintInvite(options);
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 1, claimed: 0, cleared: 0 });
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 1, claimed: 0, cleared: 0 });
    const put = kv.put;
    kv.put = async () => ({ ok: false });
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 1, claimed: 0, cleared: 0 });
    expect([...values.keys()]).toEqual([pendingKey]);
    expect(requests.map(({ init }) => init.method)).toEqual(["POST", "GET", "GET", "GET"]);
    kv.put = put;
    expect(await pollPendingVoiceprintInvites(options)).toEqual({ pending: 0, claimed: 1, cleared: 0 });
    expect(JSON.parse(values.get(grantKey)!).displayName).toBe(options.recipientName);
  });

  test("projects legacy records onto metadata when reading and writing, filtering expired peers", async () => {
    const { options, values } = consentSpace();
    const legacy = {
      delegateId: callback.delegationCid, displayName: "Zoë", ownerDid: callback.ownerDid,
      savedAt: "2026-12-01T00:00:00Z", expiresAt: callback.expiresAt,
      delegation: "signed-grant", voiceprint: { ciphertext: "template" },
    };
    values.set(grantKey, JSON.stringify(legacy));
    expect(await loadActiveVoiceprintDelegations(options.tcw, { nowMs })).toEqual([{
      delegateId: legacy.delegateId, displayName: legacy.displayName, ownerDid: legacy.ownerDid,
      expiresAt: legacy.expiresAt, lastUsedAt: legacy.savedAt,
    }]);
    expect(await saveVoiceprintDelegation(options.tcw, legacy)).toBe(true);
    const saved = JSON.parse(values.get(grantKey)!);
    expect(saved).not.toHaveProperty("delegation");
    expect(saved).not.toHaveProperty("voiceprint");
    expect(await loadActiveVoiceprintDelegations(options.tcw, { nowMs: Date.parse(legacy.expiresAt) })).toEqual([]);
  });

  test("rejects other purposes and strips secrets from consent results", () => {
    expect(parseBiometricConsentCallbackObject({ ...callback, purpose: "voiceprint_app_match" })).toBeNull();
    expect(parseBiometricConsentCallbackObject({ ...callback, biometricOnly: false })).toBeNull();
    const raw = { ...callback, delegation: "signed-grant", sealedVoiceprint: { ciphertext: "template" } };
    expect(parseBiometricConsentCallbackObject(raw)).toEqual(callback);
  });
});
