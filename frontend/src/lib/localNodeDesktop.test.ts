import { describe, expect, test } from "bun:test";
import {
  extractLocalLinkName,
  isDesktopTauri,
  resolveDesktopLocalNodeSignInHints,
  type LocalNodeDesktopClient,
} from "./localNodeDesktop";

describe("localNodeDesktop", () => {
  test("extracts single-label localLinkName from local and remote tinycloud.link URLs", () => {
    expect(extractLocalLinkName("https://tc-abc123456789.local.tinycloud.link:8443")).toBe("tc-abc123456789");
    expect(extractLocalLinkName("https://tc-abc123456789.tinycloud.link")).toBe("tc-abc123456789");
    expect(extractLocalLinkName("https://bad.sub.tinycloud.link")).toBeUndefined();
    expect(extractLocalLinkName("https://node.tinycloud.xyz")).toBeUndefined();
    expect(extractLocalLinkName(null)).toBeUndefined();
  });

  test("returns empty hints outside Tauri or when local node is uninstalled/stopped", async () => {
    expect(isDesktopTauri()).toBe(false);
    expect(await resolveDesktopLocalNodeSignInHints(null)).toEqual({});

    const stoppedClient: LocalNodeDesktopClient = {
      getStatus: async () => ({
        installed: true,
        running: false,
        url: "http://127.0.0.1:8081",
        nodeDid: "did:key:z6MkLocal",
        lanUrl: "https://tc-abc123456789.local.tinycloud.link:8443",
        remoteUrl: null,
        error: null,
      }),
      control: async () => {
        throw new Error("unused");
      },
    };
    expect(await resolveDesktopLocalNodeSignInHints(stoppedClient)).toEqual({});
  });

  test("returns loopback, link name, and DID hints when desktop local node is running", async () => {
    const runningClient: LocalNodeDesktopClient = {
      getStatus: async () => ({
        installed: true,
        running: true,
        url: "http://127.0.0.1:8081",
        nodeDid: "did:key:z6MkLocal",
        lanUrl: "https://tc-abc123456789.local.tinycloud.link:8443",
        remoteUrl: "https://tc-abc123456789.tinycloud.link",
        error: null,
      }),
      control: async () => {
        throw new Error("unused");
      },
    };

    expect(await resolveDesktopLocalNodeSignInHints(runningClient)).toEqual({
      localNodeUrl: "http://127.0.0.1:8081",
      expectedNodeDid: "did:key:z6MkLocal",
      localLinkName: "tc-abc123456789",
    });
  });
});
