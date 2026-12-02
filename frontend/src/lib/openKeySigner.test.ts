import { describe, expect, test } from "bun:test";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { bindRuntimeSigner, requestPermissionsDeclared } from "./openKeySigner";

describe("bindRuntimeSigner", () => {
  for (const keyType of ["MANAGED", "EXTERNAL", undefined] as const) {
    test(`always declares { openKey: true } when keyType is ${String(keyType)}`, async () => {
      const calls: Array<{
        signer?: { signMessage(message: string): Promise<string> };
        options?: { openKey?: boolean };
      }> = [];
      const tcw = {
        setRuntimePermissionSigner(
          signer?: { signMessage(message: string): Promise<string> },
          options?: { openKey?: boolean },
        ) {
          calls.push({ signer, options });
        },
      } as unknown as TinyCloudWeb;

      const declared = bindRuntimeSigner(tcw, {
        ...(keyType === undefined ? {} : { keyType }),
        openkey: { signMessage: async ({ message }) => ({ signature: `sig:${message}` }) },
      });

      expect(declared).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.options).toEqual({ openKey: true });
      expect(await calls[0]?.signer?.signMessage("hello")).toBe("sig:hello");
    });
  }
});

describe("requestPermissionsDeclared", () => {
  const permissions: PermissionEntry[] = [];

  for (const { label, error } of [
    { label: "OpenKey USER_CANCELLED", error: { code: "USER_CANCELLED", message: "User cancelled the request" } },
    { label: "wrapped USER_CANCELLED", error: new Error("cancelled", { cause: { code: "USER_CANCELLED" } }) },
    { label: "EIP-1193 wallet cancel 4001", error: { code: 4001, message: "User rejected the request." } },
    { label: "wallet ACTION_REJECTED", error: { code: "ACTION_REJECTED", message: "User rejected" } },
    { label: "wrapped wallet cancel 4001", error: new Error("sign failed", { cause: { code: 4001 } }) },
  ]) {
    test(`maps ${label} to { approved: false } when declared`, async () => {
      const tcw = {
        requestPermissions: async () => {
          throw error;
        },
      } as unknown as TinyCloudWeb;

      expect(await requestPermissionsDeclared(tcw, permissions, { expiryMs: 60_000 }, true)).toEqual({ approved: false });
    });
  }

  test("rethrows non-cancel failures even when declared", async () => {
    const failure = { code: "TIMEOUT", message: "timed out" };
    const tcw = {
      requestPermissions: async () => {
        throw failure;
      },
    } as unknown as TinyCloudWeb;

    await expect(requestPermissionsDeclared(tcw, permissions, { expiryMs: 60_000 }, true)).rejects.toBe(failure);
  });

  test("rethrows cancel when not declared", async () => {
    const cancel = { code: "USER_CANCELLED", message: "User cancelled the request" };
    const tcw = {
      requestPermissions: async () => {
        throw cancel;
      },
    } as unknown as TinyCloudWeb;

    await expect(requestPermissionsDeclared(tcw, permissions, { expiryMs: 60_000 }, false)).rejects.toBe(cancel);
  });
});
