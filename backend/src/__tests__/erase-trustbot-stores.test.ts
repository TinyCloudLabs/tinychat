import { describe, expect, test } from "bun:test";
import { startEraseTrustbotStores } from "../services/erase-trustbot-stores.js";
import type { startTrustBotReads } from "../trustbot-reads/setup.js";

// TC-4416: the erase starts TrustBot's grant stores when TrustBot reads are off for serving. A start that threw here (an identifier
// left over from a removed agent service) would fail every erase on a process with the enclave socket.
type Start = typeof startTrustBotReads;
type StartOptions = Parameters<Start>[0];

const base = { backendNode: { id: "node" }, backendDid: "did:pkh:backend", host: "https://node.example" } as unknown as Pick<StartOptions, "backendNode" | "backendDid" | "host">;
const MCP_DID = "did:pkh:eip155:1:0x00000000000000000000000000000000000000c1";

function recordingStart(result: Awaited<ReturnType<Start>>) {
  const calls: StartOptions[] = [];
  const start: Start = async options => { calls.push(options); return result; };
  return { start, calls };
}

const reads = (name: string) => ({ name, recordKey: (address: string) => `${name}/${address}`, erase: async () => {} });

describe("the erase's TrustBot grant stores", () => {
  test.each([
    ["set", MCP_DID, [MCP_DID]],
    ["unset", undefined, [undefined]],
  ])("starts with the backend identity and the delegate list TrustBot's own start passes, MCP chat DID %s", async (_label, mcp, delegates) => {
    const telegram = reads("telegram");
    const primary = Object.assign(reads("primary"), { telegram }) as unknown as Awaited<ReturnType<Start>>;
    const { start, calls } = recordingStart(primary);

    const stores = await startEraseTrustbotStores(start, base, { MCP_CHAT_SERVICE_DID: mcp });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ ...base, otherDelegateDids: delegates });
    expect(stores).toEqual([primary, telegram]);
  });

  test("returns undefined when the enclave identity is unavailable, so the erase step fails and retries", async () => {
    const { start, calls } = recordingStart(undefined);
    expect(await startEraseTrustbotStores(start, base, {})).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
