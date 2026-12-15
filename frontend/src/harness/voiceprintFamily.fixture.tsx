import { createRoot } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { VoiceprintInviteButton } from "../capture/library/VoiceprintInviteButton";
import { voiceprintDelegationKey } from "../lib/speakerNaming/voiceprintDelegationStore";

// A fresh tab with a local web contact, but no OAuth session or pending links.
const ownerDid = `did:pkh:eip155:1:0x${"b".repeat(40)}`;
const values = new Map([[voiceprintDelegationKey("legacy"), JSON.stringify({
  ownerDid, displayName: "Alice Chen", delegateId: "legacy", expiresAt: "2099-01-01T00:00:00Z",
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

createRoot(document.getElementById("root")!).render(
  <VoiceprintInviteButton tcw={tcw} variant="inline" openkeyHost="https://openkey.so" />,
);
