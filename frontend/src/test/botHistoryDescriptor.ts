import { KEY_WRAP_V3_ALG, NETWORK_KEY_ATTESTATION_TYPE } from "@tinycloud/sdk-services/encryption";
import type { KeyDescriptor } from "@tinycloud/sdk-services/encryption/named-keys";
import { BOT_HISTORY_KEY_PATH } from "@tinycloud/sdk-services";

const DEFAULT_KEM_BYTES = new Uint8Array(1184).fill(1);
const DEFAULT_KEM_B64 = btoa(String.fromCharCode(...DEFAULT_KEM_BYTES));
const DEFAULT_KEM_HASH = "0".repeat(64);
const DEFAULT_ENC_HASH = "1".repeat(64);
const DEFAULT_NODE_ID = "did:key:z6MkTestNode";
const DEFAULT_NODE_SIG = btoa(String.fromCharCode(...new Uint8Array(64).fill(2)));

export function makeTestBotHistoryKeyDescriptor(
  networkId: string,
  overrides: Partial<KeyDescriptor> = {},
): KeyDescriptor {
  const keyPath = overrides.keyPath ?? BOT_HISTORY_KEY_PATH;
  const keyVersion = overrides.keyVersion ?? 1;
  const publicKemKey = overrides.publicKemKey ?? DEFAULT_KEM_B64;
  const publicKemKeyHash = overrides.publicKemKeyHash ?? DEFAULT_KEM_HASH;
  return {
    networkId,
    keyPath,
    alg: "x25519-aes256gcm/v1",
    keyVersion,
    publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
    publicKemKey,
    publicKemKeyHash,
    keyAttestation: {
      type: NETWORK_KEY_ATTESTATION_TYPE,
      networkId,
      keyPath,
      keyVersion,
      alg: KEY_WRAP_V3_ALG,
      publicEncryptionKeyHash: DEFAULT_ENC_HASH,
      publicKemKeyHash,
      nodeId: DEFAULT_NODE_ID,
      nodeSignature: DEFAULT_NODE_SIG,
    },
    kind: "deletable",
    state: "active",
    ...overrides,
  };
}
