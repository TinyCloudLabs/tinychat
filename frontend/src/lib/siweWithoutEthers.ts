import type { Plugin } from "vite";

// Used by vite.config.ts. `siwe` (reached from @tinycloud/sdk-core at boot) requires all of `ethers` at load time, but
// only its verify() path calls it: SiweMessage parsing and prepareMessage() never do, and the web app never verifies a
// SIWE signature with siwe (sign-in checks go through the SDK). This plugin gives siwe's `ethers` imports, and only
// those, a module whose functions throw, so ethers leaves the AppRoot chunk. Every other importer keeps real ethers.

const SIWE_ETHERS = "\0siwe-without-ethers";
const SIWE_DIST = /[\\/]node_modules[\\/]siwe[\\/]dist[\\/]/;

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
      return source === "ethers" && importer && SIWE_DIST.test(importer) ? SIWE_ETHERS : null;
    },
    load(id) {
      return id === SIWE_ETHERS ? STUB : null;
    },
  };
}
