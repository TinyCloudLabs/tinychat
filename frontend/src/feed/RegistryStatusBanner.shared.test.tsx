import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import type { RegistryStatusBannerKind, RegistryStatusClient } from "@/lib/registryConsent/statusBanner";
import { fakeRegistrySdk } from "@/lib/registryConsent/testClient.fixture";
import { forgetRegistryStatusLookup, RegistryStatusBanner, sharedRegistryStatusLookup } from "./RegistryStatusBanner";

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

describe("sharedRegistryStatusLookup", () => {
  test("concurrent and back-to-back asks for one client share one lookup; another client asks on its own", async () => {
    const { client } = fakeRegistrySdk();
    const { client: other } = fakeRegistrySdk("complete", "repaired", "published", "did:pkh:eip155:1:0xother");
    const asked: RegistryStatusClient[] = [];
    const lookup = async (tcw: RegistryStatusClient): Promise<RegistryStatusBannerKind> => { asked.push(tcw); return "repair"; };
    const answers = await Promise.all([sharedRegistryStatusLookup(client, lookup), sharedRegistryStatusLookup(client, lookup)]);
    expect(answers).toEqual(["repair", "repair"]);
    expect(await sharedRegistryStatusLookup(client, lookup)).toBe("repair");
    expect(await sharedRegistryStatusLookup(other, lookup)).toBe("repair");
    expect(asked).toEqual([client, other]);
  });

  test("an answer expires after its TTL; a failure and a forget are not kept", async () => {
    const { client } = fakeRegistrySdk();
    let at = 0;
    let calls = 0;
    const lookup = async (): Promise<RegistryStatusBannerKind> => { calls += 1; return "none"; };
    await sharedRegistryStatusLookup(client, lookup, () => at);
    at = 29_999;
    await sharedRegistryStatusLookup(client, lookup, () => at);
    expect(calls).toBe(1);
    at = 30_000;
    await sharedRegistryStatusLookup(client, lookup, () => at);
    expect(calls).toBe(2);
    forgetRegistryStatusLookup(client);
    await sharedRegistryStatusLookup(client, lookup, () => at);
    expect(calls).toBe(3);

    const { client: flaky } = fakeRegistrySdk();
    await expect(sharedRegistryStatusLookup(flaky, async () => { throw new Error("down"); })).rejects.toThrow("down");
    expect(await sharedRegistryStatusLookup(flaky, async () => "repair")).toBe("repair");
  });
});

describe("RegistryStatusBanner mounts", () => {
  test("three mounts for one account make one registry status lookup", async () => {
    restore = installDom();
    const sdk = fakeRegistrySdk("incomplete");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/chat/feed"]}>
          <RegistryStatusBanner tcw={sdk.client} />
          <RegistryStatusBanner tcw={sdk.client} />
          <RegistryStatusBanner tcw={sdk.client} />
        </MemoryRouter>,
      );
    });
    expect(container.querySelectorAll('[data-testid="repair-storage-banner"]')).toHaveLength(3);
    expect(sdk.log.filter((entry) => entry.startsWith("inspect"))).toHaveLength(1);
  });
});
