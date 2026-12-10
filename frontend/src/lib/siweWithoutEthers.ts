import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

// Used by vite.config.ts. `siwe` (reached from @tinycloud/sdk-core at boot) requires all of `ethers` at load time, but
// only its verify() path calls it: SiweMessage parsing and prepareMessage() never do, and the web app never verifies a
// SIWE signature with siwe (sign-in checks go through the SDK). This plugin gives siwe's `ethers` imports, and only
// those, a module whose functions throw, so ethers leaves the AppRoot chunk. Every other importer keeps real ethers.
// Only siwe 3.x is stubbed: that is the major this was checked against (verify() is its only ethers use). Another
// major (siwe 2 under @tinyboilerplate, or a future 4) keeps real ethers until it is checked the same way.

const SIWE_ETHERS = "\0siwe-without-ethers";
const SIWE_DIST = /^(.*[\\/]node_modules[\\/]siwe)[\\/]dist[\\/]/;
const STUBBED_MAJOR = "3";

const majors = new Map<string, string | null>();
function siweMajor(packageDir: string): string | null {
  if (!majors.has(packageDir)) {
    let major: string | null = null;
    try {
      const { version } = JSON.parse(readFileSync(`${packageDir}/package.json`, "utf8")) as { version?: unknown };
      if (typeof version === "string") major = version.split(".")[0];
    } catch {
      major = null;
    }
    majors.set(packageDir, major);
  }
  return majors.get(packageDir)!;
}

/** True when `importer` is a file of siwe 3.x's dist. */
export function isSiwe3Dist(importer: string): boolean {
  const match = SIWE_DIST.exec(importer);
  return match !== null && siweMajor(match[1]) === STUBBED_MAJOR;
}

const STUB = `
const unavailable = (name) => () => {
  throw new Error("ethers." + name + " is not bundled in the web app; siwe's verify() is unavailable here.");
};
export const ethers = {
  verifyMessage: unavailable("verifyMessage"),
  hashMessage: unavailable("hashMessage"),
  getAddress: unavailable("getAddress"),
};
export class Contract {
  constructor() {
    unavailable("Contract")();
  }
}
export default { ethers, Contract };
`;

export function siweWithoutEthers(): Plugin {
  return {
    name: "tinychat-siwe-without-ethers",
    enforce: "pre",
    resolveId(source, importer) {
      return source === "ethers" && importer && isSiwe3Dist(importer) ? SIWE_ETHERS : null;
    },
    load(id) {
      return id === SIWE_ETHERS ? STUB : null;
    },
  };
}
