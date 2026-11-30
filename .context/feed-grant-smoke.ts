import { TinyCloudNode } from "@tinycloud/node-sdk";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const host = "http://127.0.0.1:19404";
const root = "xyz.tinycloud.tinychat";
const output = `${root}/feed/feed_output_fixture_a`;
const responses = `${root}/feed/feed_responses_fixture_a`;
const otherResponses = `${root}/feed/feed_responses_fixture_b`;
const registry = `${root}/home_feed`;
const permissions = [
  { service: "tinycloud.sql", space: "applications", path: `${root}/feed/`, actions: ["read", "write", "schema"], skipPrefix: true },
  { service: "tinycloud.sql", space: "applications", path: registry, actions: ["read", "write", "schema"], skipPrefix: true },
  { service: "tinycloud.hooks", space: "applications", path: `sql/${root}/feed/`, actions: ["subscribe"], skipPrefix: true },
];
const privateKey = randomBytes(32).toString("hex");
const owner = new TinyCloudNode({
  privateKey, host, prefix: "applications", autoCreateSpace: true,
  autoBootstrapAccount: false, includeAccountRegistryPermissions: false,
  manifest: { manifest_version: 1, app_id: root, name: "Synthetic Home feed rehearsal", prefix: "", space: "applications", defaults: false, includePublicSpace: false, permissions },
});
await owner.signIn();
for (const resource of [output, responses, otherResponses, registry]) {
  const result = await owner.sql.db(resource).execute("CREATE TABLE IF NOT EXISTS fixture_probe (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
  if (!result.ok) throw new Error(`Owner schema ${resource}: ${JSON.stringify(result.error)}`);
}
for (const resource of [output, responses, otherResponses]) {
  const result = await owner.sql.db(resource).execute("INSERT OR REPLACE INTO fixture_probe (id,value) VALUES (?,?)", ["fixture", resource]);
  if (!result.ok) throw new Error(`Owner write: ${JSON.stringify(result.error)}`);
}
writeFileSync("/tmp/tc2204-node-224dd.2tuglJ/owner-fixture.json", JSON.stringify({ synthetic: true, privateKey, host, ownerDid: owner.did, spaceId: owner.spaceId, output, responses, otherResponses, registry }), { mode: 0o600 });
console.log(JSON.stringify({ synthetic: true, host, ownerDid: owner.did, spaceId: owner.spaceId, result: "owner schema and writes succeeded", resources: [output,responses,otherResponses,registry] }));
await owner.signOut();
