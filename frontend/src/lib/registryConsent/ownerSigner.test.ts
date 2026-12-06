import { describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { openKeyOwnerSigner, type StepUpConnect } from "../../apps/stepUp";
import { isReadOnlySession, markReadOnlySession } from "../replication/readOnlyAccountProvider";
import { ownerSignerFor } from "./ownerSigner";

const OWNER = "0x00000000000000000000000000000000000abcd1";
const SESSION = { address: OWNER, chainId: 1, sessionKey: "k", siwe: "" };

function client(session: typeof SESSION | null = SESSION) {
  const bound: unknown[] = [];
  const tcw = { session: () => session ?? undefined, setRuntimePermissionSigner: (...args: unknown[]) => { bound.push(args); } };
  return { tcw: tcw as unknown as TinyCloudWeb, bound };
}

function connection(address = OWNER) {
  const signed: string[] = [];
  const connect: StepUpConnect = async () => ({
    address,
    openkey: { signMessage: async ({ message }) => { signed.push(message); return { signature: "0xsig" }; } },
  });
  return { connect, signed };
}

describe("ownerSignerFor", () => {
  test("only a restored (read-only) client gets a signer, and creating it asks for nothing", () => {
    const restored = {} as never;
    const signedIn = {} as never;
    markReadOnlySession(restored);
    expect(isReadOnlySession(signedIn)).toBe(false);
    expect(ownerSignerFor(signedIn)).toBeUndefined();
    expect(typeof ownerSignerFor(restored)).toBe("function");
  });
});

describe("openKeyOwnerSigner", () => {
  test("connects OpenKey and signs exactly the message it is given, changing nothing on the session", async () => {
    const { tcw, bound } = client();
    const { connect, signed } = connection();
    expect(await openKeyOwnerSigner(tcw, connect)("hello")).toBe("0xsig");
    expect(signed).toEqual(["hello"]);
    expect(bound).toEqual([]);
  });

  test("refuses when OpenKey is connected for another owner: nothing is signed", async () => {
    const { tcw } = client();
    const { connect, signed } = connection("0x0000000000000000000000000000000000000002");
    await expect(openKeyOwnerSigner(tcw, connect)("hello")).rejects.toThrow("one_apps_owner_changed");
    expect(signed).toEqual([]);
  });

  test("refuses when the client has no session", async () => {
    const { tcw } = client(null);
    const { connect, signed } = connection();
    await expect(openKeyOwnerSigner(tcw, connect)("hello")).rejects.toThrow("one_apps_owner_changed");
    expect(signed).toEqual([]);
  });
});
