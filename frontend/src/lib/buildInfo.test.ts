// The build line's formatter (TC-840): visible UI displays clean version and
// optional build number without prerelease tags or beta/stable channel labels,
// while diagnostic formatting retains the raw version and release channel.
import { afterEach, describe, expect, test } from "bun:test";

import {
  __setBuildInfoForTests,
  __setInjectedBuildInfoForTests,
  channelOf,
  formatBuildInfo,
  formatDiagnosticBuildInfo,
  resolveBuildInfo,
  resolveDiagnosticBuildInfo,
  resolveRawBuildInfo,
  targetLabel,
} from "./buildInfo";

afterEach(() => {
  __setBuildInfoForTests(null);
  __setInjectedBuildInfoForTests(null);
});

describe("formatBuildInfo", () => {
  test("a native dev build: clean version, build number, target, dev channel, bundle id, short sha", () => {
    expect(
      formatBuildInfo({
        version: "0.6.0-beta.13",
        build: "160",
        target: "android",
        appId: "xyz.tinycloud.exo.dev",
        commit: "abc1234def5678",
      }),
    ).toBe("TinyCloud One 0.6.0 (160) · android · dev · xyz.tinycloud.exo.dev · abc1234");
  });

  test("web prerelease without explicit build number: promotes numeric prerelease tag to build number and omits beta channel", () => {
    expect(formatBuildInfo({ version: "0.30.0-beta.27", target: "web", channel: "beta", commit: "89936d5" })).toBe(
      "TinyCloud One 0.30.0 (27) · web · 89936d5",
    );
    expect(formatBuildInfo({ version: "0.6.0-beta.13", target: "web", commit: "67b1c77" })).toBe(
      "TinyCloud One 0.6.0 (13) · web · 67b1c77",
    );
  });

  test("non-numeric prereleases and stable releases render clean semver and omit beta/stable channel", () => {
    expect(formatBuildInfo({ version: "0.30.0-beta", target: "web", channel: "beta", commit: "89936d5" })).toBe(
      "TinyCloud One 0.30.0 · web · 89936d5",
    );
    expect(formatBuildInfo({ version: "0.30.0-rc.abc", target: "web", channel: "beta", commit: "89936d5" })).toBe(
      "TinyCloud One 0.30.0 · web · 89936d5",
    );
    expect(formatBuildInfo({ version: "0.30.0", target: "web", channel: "stable", commit: "89936d5" })).toBe(
      "TinyCloud One 0.30.0 · web · 89936d5",
    );
    expect(formatBuildInfo({ version: "0.6.0", target: "ios", appId: "xyz.tinycloud.exo" })).toBe(
      "TinyCloud One 0.6.0 · ios · xyz.tinycloud.exo",
    );
  });

  test("an iOS archive uses clean semver, native build number, and omits beta channel in visible UI", () => {
    expect(
      formatBuildInfo({
        version: "0.6.0-beta.13",
        build: "1042",
        target: "ios",
        channel: "beta",
        appId: "xyz.tinycloud.exo",
        commit: "deadbeef99",
      }),
    ).toBe("TinyCloud One 0.6.0 (1042) · ios · xyz.tinycloud.exo · deadbee");
  });

  test("a desktop build carries its CFBundleVersion without prerelease or beta labels", () => {
    expect(
      formatBuildInfo({ version: "0.6.0-beta.13", build: "600013", target: "desktop-macos", appId: "xyz.tinycloud.exo" }),
    ).toBe("TinyCloud One 0.6.0 (600013) · desktop-macos · xyz.tinycloud.exo");
  });

  test("nothing is invented: missing sources leave segments out", () => {
    expect(formatBuildInfo({ target: "web" })).toBe("TinyCloud One unknown · web");
    expect(formatBuildInfo({})).toBe("TinyCloud One unknown");
    // Whitespace-only fields are absent too.
    expect(formatBuildInfo({ version: "  ", build: " ", commit: " ", appId: "  " })).toBe("TinyCloud One unknown");
  });

  test("a seven-character sha is kept as is; longer ones are cut to seven", () => {
    expect(formatBuildInfo({ version: "1.0.0", commit: "1234567" })).toContain("· 1234567");
    expect(formatBuildInfo({ version: "1.0.0", commit: "1234567890abcdef" })).toContain("· 1234567");
  });
});

describe("formatDiagnosticBuildInfo & resolvers", () => {
  test("diagnostic formatting retains raw semver prerelease tags and beta/stable channels", () => {
    expect(
      formatDiagnosticBuildInfo({
        version: "0.30.0-beta.27",
        target: "web",
        channel: "beta",
        commit: "89936d5",
      }),
    ).toBe("TinyCloud One 0.30.0-beta.27 · web · beta · 89936d5");
    expect(
      formatDiagnosticBuildInfo({
        version: "0.6.0-beta.13",
        build: "1042",
        target: "ios",
        channel: "beta",
        appId: "xyz.tinycloud.exo",
        commit: "deadbeef99",
      }),
    ).toBe("TinyCloud One 0.6.0-beta.13 (1042) · ios · beta · xyz.tinycloud.exo · deadbee");
    expect(
      formatDiagnosticBuildInfo({
        version: "0.6.0",
        target: "ios",
        appId: "xyz.tinycloud.exo",
      }),
    ).toBe("TinyCloud One 0.6.0 · ios · stable · xyz.tinycloud.exo");
  });

  test("resolveBuildInfo hides beta while resolveDiagnosticBuildInfo and resolveRawBuildInfo retain raw metadata", async () => {
    __setInjectedBuildInfoForTests({
      version: "0.30.0-beta.27",
      commit: "89936d5abcdef",
      channel: "beta",
    });

    expect(await resolveBuildInfo("web")).toBe("TinyCloud One 0.30.0 (27) · web · 89936d5");
    expect(await resolveDiagnosticBuildInfo("web")).toBe("TinyCloud One 0.30.0-beta.27 · web · beta · 89936d5");
    expect(await resolveRawBuildInfo("web")).toEqual({
      version: "0.30.0-beta.27",
      build: undefined,
      target: "web",
      commit: "89936d5abcdef",
      channel: "beta",
    });
  });
});

describe("channelOf", () => {
  test("the pipeline's own word wins over the version's", () => {
    expect(channelOf({ channel: "beta", version: "0.6.0" })).toBe("beta");
    expect(channelOf({ channel: "stable", version: "0.6.0-beta.13" })).toBe("stable");
    expect(channelOf({ channel: "nightly" as string, version: "0.6.0-beta.13" })).toBe("beta");
  });

  test("derived from the version or the bundle id when unsaid", () => {
    expect(channelOf({ version: "0.6.0-beta.13" })).toBe("beta");
    expect(channelOf({ version: "0.6.0", appId: "xyz.tinycloud.exo.dev" })).toBe("dev");
    expect(channelOf({ version: "0.6.0" })).toBe("stable");
    expect(channelOf({})).toBeUndefined();
  });
});

describe("targetLabel", () => {
  test("the desktop app ships for macOS only; the rest name themselves", () => {
    expect(targetLabel("tauri")).toBe("desktop-macos");
    expect(targetLabel("ios")).toBe("ios");
    expect(targetLabel("android")).toBe("android");
    expect(targetLabel("web")).toBe("web");
  });
});

test("the build line leads with the product name it is given", () => {
  expect(formatBuildInfo({ version: "0.13.0", target: "web", product: "TinyCloud One" })).toBe("TinyCloud One 0.13.0 · web");
});
