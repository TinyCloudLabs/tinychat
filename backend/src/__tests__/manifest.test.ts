import { describe, expect, it } from "bun:test";
import { APP_ID, type ServerInfoPermission } from "@tinyboilerplate/core";
import {
  backendDelegationPolicyHash,
  backendManifestConfig,
  backendDelegationResolvedPermissions,
  resolvePermissions,
  runtimeManifest,
} from "../manifest.js";

describe("TinyChat manifest and backend policy", () => {
  // DataVaultService has two storage layouts. The local-envelope one stores an
  // entry as TWO objects (`keys/<vaultKey>` + `vault/<vaultKey>`); the
  // network-encrypted one stores only `vault/<vaultKey>`. node-sdk's
  // createVaultService always passes an `encryption` config and
  // `usesNetworkEncryption` is just `encryption !== undefined`, so the secrets
  // vault is ALWAYS network-encrypted and `keys/` is never touched — a probe on
  // a fresh session read it back KV_NOT_FOUND. No `keys/` grant is declared,
  // deliberately: granting a path the code cannot reach is dead surface. Re-add
  // it only if the SDK ever exposes a local-envelope mode.
  it("declares no keys/ grant — the network-encrypted vault never writes that path", () => {
    const manifest = runtimeManifest();
    const paths = (manifest.permissions ?? []).map(
      (permission) => permission.path,
    );
    expect(paths.some((path) => path.startsWith("keys/"))).toBe(false);
  });

  // TC-4601 split-secrets policy: the served manifest declares no `secrets` block. OpenKey treats any grant that reaches
  // secrets (or decrypts outside `default/share/`) as sensitive, which would turn the sign-in's renewal off by default;
  // so the browser asks for each connector key's vault entry (with delete, so disconnect needs no second ask) and its
  // exact named key on use (frontend/src/lib/connectors/connectorSecrets.ts, `ensureConnectorSecretsGrant`). Source API
  // keys keep Listen's global names and OAuth refresh tokens stay scoped to their connector
  // (frontend/src/lib/connectors/encryptionGrant.ts, `CONNECTOR_SECRETS_KV`). The backend's own custody of a cohort
  // address's Fireflies credential (CONNECTOR_CREDENTIAL_MASTER, plan §6.2) never went through the user's secrets space.
  it("declares no secrets block: connector keys are asked for on use", () => {
    const manifest = runtimeManifest();
    expect(manifest.secrets).toBeUndefined();
    expect((manifest.permissions ?? []).some((permission) => permission.space === "secrets")).toBe(false);
  });

  it("derives and hashes backend policy from resolved runtime manifest permissions", () => {
    const backendDid = "did:key:z6MkBackend";
    const config = backendManifestConfig(backendDid);
    const resolved = backendDelegationResolvedPermissions(backendDid);

    expect(config.name).toBe("TinyCloud One Backend");
    expect(config.expiry).toBe("90d");
    expect(config.permissions.map(({ service, path, actions }) => ({ service, path, actions }))).toEqual([
      { service: "tinycloud.sql", path: "connectors", actions: ["read", "write"] },
      { service: "tinycloud.kv", path: "connectors/tinycloud-transcriber/", actions: ["get", "put"] },
    ]);
    expect(resolved.map(({ service, path, actions }) => ({ service, path, actions }))).toEqual([
      { service: "tinycloud.sql", path: `${APP_ID}/connectors`, actions: ["tinycloud.sql/read", "tinycloud.sql/write"] },
      { service: "tinycloud.kv", path: `${APP_ID}/connectors/tinycloud-transcriber/`, actions: ["tinycloud.kv/get", "tinycloud.kv/put"] },
    ]);
    expect(backendDelegationPolicyHash(backendDid)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("binds the backend policy hash to the backend DID", () => {
    expect(backendDelegationPolicyHash("did:key:z6MkBackendA")).not.toBe(
      backendDelegationPolicyHash("did:key:z6MkBackendB"),
    );
  });

  // The resolved policy is memoized for the process lifetime (§9.3) but is stored by
  // callers and serialized onto the wire, so each call must hand back its own array.
  it("hands every caller its own copy of the memoized resolved policy", () => {
    const first = backendDelegationResolvedPermissions("did:key:z6MkBackend");
    const second = backendDelegationResolvedPermissions("did:key:z6MkBackend");

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(second[0]!.actions).not.toBe(first[0]!.actions);

    first[0]!.actions.push("tinycloud.kv/tamper");
    expect(
      backendDelegationResolvedPermissions("did:key:z6MkBackend")[0]!.actions,
    ).not.toContain("tinycloud.kv/tamper");
  });

  it("exposes agent docs metadata and permission descriptions without changing policy hash or resolved capabilities", () => {
    const manifest = runtimeManifest();
    const manifestDocs = (manifest as { docs?: unknown }).docs;
    expect(manifestDocs).toEqual([
      {
        url: "https://agents.tinycloud.xyz/skills/feed.md",
        title: "TinyCloud One Feed skill",
        description: "Read before publishing cards, reading responses, or replying in TinyCloud One Feed.",
      },
    ]);

    const feedDbPermissions = manifest.permissions.filter(
      (permission) =>
        permission.service === "tinycloud.sql" &&
        (permission.path === "home_feed" || permission.path === "feed/"),
    );
    expect(feedDbPermissions).toHaveLength(2);
    for (const permission of feedDbPermissions) {
      expect(permission.description).toContain("https://agents.tinycloud.xyz/skills/feed.md");
    }

    // Adding docs metadata and Feed guide descriptions must keep the backend policy hash invariant.
    expect(backendDelegationPolicyHash("did:key:z6MkBackend")).toBe(
      "0f2f77926c7db64c7f4bda7ec4d262d693af873172444f17d0e4bce6090da358",
    );

    const delegationPermissions = backendManifestConfig("did:key:z6MkBackend").permissions;
    const strippedManifest = {
      ...manifest,
      permissions: manifest.permissions.map(({ description: _description, ...rest }) => rest),
    };
    delete (strippedManifest as { docs?: unknown }).docs;

    expect(resolvePermissions(manifest, delegationPermissions)).toEqual(
      resolvePermissions(strippedManifest, delegationPermissions),
    );
  });
});

// `resolveManifest` is neither order- nor length-preserving, so `resolvePermissions` must
// match resolved entries back to their inputs by resolved path, never by array index.
// With the single-entry policy that ships today the difference is unobservable; with any
// multi-entry policy an index zip silently moves `skipPrefix`/`description` onto the wrong
// entry, and a lost `skipPrefix: true` changes the resolved path form and therefore both
// the coverage check and the policy hash (§3.2).
describe("resolvePermissions entry attribution", () => {
  // The `tinycloud.vault` entry is the load-bearing one: the SDK rewrites it to a
  // `tinycloud.kv` grant at `vault/<path>`, which the requested-path filter never matches,
  // so it drops out of the MIDDLE of the resolved array and shifts every index after it.
  const POLICY_ENTRIES: readonly ServerInfoPermission[] = [
    {
      service: "tinycloud.kv",
      path: "threads/",
      actions: ["get", "put", "del", "list"],
      description: "threads kv",
    },
    {
      service: "tinycloud.vault",
      path: "fireflies/API_KEY",
      actions: ["read", "write"],
      skipPrefix: true,
      description: "fireflies secret",
    },
    {
      service: "tinycloud.sql",
      path: "connectors",
      actions: ["read", "write"],
      description: "connectors sql",
    },
    {
      service: "tinycloud.kv",
      space: "secrets",
      path: "vault/other/API_KEY",
      actions: ["get", "put"],
      skipPrefix: true,
      description: "secrets space kv",
    },
    {
      service: "tinycloud.kv",
      path: "connectors/",
      actions: ["get", "put", "del", "list"],
      description: "connectors kv",
    },
  ];

  // Every entry that survives the filter, keyed by the resolved `service` + `path` the
  // node will see. The vault entry is deliberately absent: it resolves to a path outside
  // the requested set.
  const EXPECTED: Record<
    string,
    { description: string; skipPrefix: boolean | undefined }
  > = {
    [`tinycloud.kv ${APP_ID}/threads/`]: {
      description: "threads kv",
      skipPrefix: undefined,
    },
    [`tinycloud.sql ${APP_ID}/connectors`]: {
      description: "connectors sql",
      skipPrefix: undefined,
    },
    [`tinycloud.kv ${APP_ID}/connectors/`]: {
      description: "connectors kv",
      skipPrefix: undefined,
    },
    "tinycloud.kv vault/other/API_KEY": {
      description: "secrets space kv",
      skipPrefix: true,
    },
  };

  function permutations<T>(items: readonly T[]): T[][] {
    if (items.length <= 1) return [[...items]];
    return items.flatMap((item, index) =>
      permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
        (rest) => [item, ...rest],
      ),
    );
  }

  function attributionOf(resolved: readonly ServerInfoPermission[]) {
    return Object.fromEntries(
      resolved.map((permission) => [
        `${permission.service} ${permission.path}`,
        {
          description: permission.description,
          skipPrefix: permission.skipPrefix,
        },
      ]),
    );
  }

  it("keeps description and skipPrefix on their own entries under every input order", () => {
    const manifest = runtimeManifest();
    const orders = permutations(POLICY_ENTRIES);
    expect(orders).toHaveLength(120);

    for (const order of orders) {
      const resolved = resolvePermissions(manifest, order);

      expect(resolved).toHaveLength(Object.keys(EXPECTED).length);
      expect(attributionOf(resolved)).toEqual(EXPECTED);
    }
  });

  it("resolves the same policy regardless of the order the entries are declared in", () => {
    const manifest = runtimeManifest();
    const canonical = (permissions: readonly ServerInfoPermission[]) =>
      resolvePermissions(manifest, permissions)
        .map((permission) => JSON.stringify(permission))
        .sort();

    const declared = canonical(POLICY_ENTRIES);
    for (const order of permutations(POLICY_ENTRIES)) {
      expect(canonical(order)).toEqual(declared);
    }
  });

  it("still attributes correctly when the policy has a single entry", () => {
    const resolved = resolvePermissions(runtimeManifest(), [
      {
        service: "tinycloud.kv",
        path: "threads/",
        actions: ["get", "put", "del", "list"],
        description: "threads kv",
      },
    ]);

    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.path).toBe(`${APP_ID}/threads/`);
    expect(resolved[0]!.description).toBe("threads kv");
    expect(resolved[0]!.skipPrefix).toBeUndefined();
  });
});
