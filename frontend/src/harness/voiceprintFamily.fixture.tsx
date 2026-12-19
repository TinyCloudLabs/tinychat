import { createRoot } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { SuggestSpeakerNamesSettings } from "../chat/SuggestSpeakerNamesSettings";
import { voiceprintDelegationKey } from "../lib/speakerNaming/voiceprintDelegationStore";
import { beginStorageAccountSession } from "../lib/storageStatus";
import { useLocalThreadStorage } from "../lib/threadStore";

// A local web contact and a different contact from the old preview-capable
// registration. Only the former belongs to the production web connection.
const ownerDid = `did:pkh:eip155:1:0x${"b".repeat(40)}`;
const values = new Map([[voiceprintDelegationKey("legacy"), JSON.stringify({
  ownerDid, displayName: "Alice Chen", delegateId: "legacy", expiresAt: "2099-01-01T00:00:00Z",
})], ["xyz.tinycloud.tinychat/connectors/biometrics/delegations/v1/preview", JSON.stringify({
  ownerDid: `did:pkh:eip155:1:0x${"d".repeat(40)}`, displayName: "Preview Contact",
  delegateId: "preview", expiresAt: "2099-01-01T00:00:00Z",
})]]);
const tcw = {
  did: `did:pkh:eip155:1:0x${"a".repeat(40)}`,
  kv: {
    async get(key: string) { return { ok: values.has(key), data: { data: values.get(key) } }; },
    async put(key: string, value: string) { values.set(key, value); return { ok: true }; },
    async delete(key: string) { return { ok: values.delete(key) }; },
    async list({ path }: { path: string }) {
      return { ok: true, data: { keys: [...values.keys()].filter((key) => key.startsWith(path)) } };
    },
  },
} as unknown as TinyCloudWeb;

useLocalThreadStorage(tcw);
beginStorageAccountSession(tcw, tcw.did!, null);
createRoot(document.getElementById("root")!).render(
  <SuggestSpeakerNamesSettings tcw={tcw} openkeyHost="https://openkey.so" />,
);
