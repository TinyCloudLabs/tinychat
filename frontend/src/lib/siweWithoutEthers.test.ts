import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { build, type Rollup } from "vite";
import { isSiwe3Dist, siweWithoutEthers } from "./siweWithoutEthers";

// The copy of siwe the SDK reaches at boot: @tinycloud/sdk-core -> siwe.
const sdkCore = createRequire(import.meta.url).resolve("@tinycloud/sdk-core");
const siwe = createRequire(sdkCore).resolve("siwe");
const ethers = createRequire(siwe).resolve("ethers");

const dir = mkdtempSync(path.join(tmpdir(), "siwe-without-ethers-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function browserBuild(name: string, source: string): Promise<{ code: string; modules: string[] }> {
  const entry = path.join(dir, `${name}.entry.js`);
  writeFileSync(entry, source);
  const output = (await build({
    configFile: false,
    logLevel: "silent",
    root: dir,
    plugins: [siweWithoutEthers()],
    build: { write: false, minify: false, lib: { entry, formats: ["iife"], name: "browserBundle" } },
  })) as Rollup.RollupOutput[];
  const chunk = output[0].output.find((item): item is Rollup.OutputChunk => item.type === "chunk" && item.isEntry)!;
  return { code: chunk.code, modules: Object.keys(chunk.modules) };
}

const ETHERS = /[\\/]node_modules[\\/](?:ethers|@ethersproject)[\\/]/;
const ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const MESSAGE = [
  "app.tinycloud.xyz wants you to sign in with your Ethereum account:",
  ADDRESS,
  "",
  "",
  "URI: https://app.tinycloud.xyz",
  "Version: 1",
  "Chain ID: 1",
  "Nonce: 32891756",
  "Issued At: 2026-12-09T10:00:00.000Z",
].join("\n");

type Siwe = { SiweMessage: new (input: string | object) => { address: string; prepareMessage(): string; verify(p: object, o?: object): Promise<{ success: boolean }> } };

test("siwe parses and prepares messages without ethers in the bundle; verify() fails closed", async () => {
  const { code, modules } = await browserBuild("siwe", `export { SiweMessage } from ${JSON.stringify(siwe)};\n`);
  expect(modules.filter((id) => ETHERS.test(id))).toEqual([]);
  const { SiweMessage } = runInNewContext(`${code}\nbrowserBundle`, { self: { crypto: globalThis.crypto }, crypto: globalThis.crypto, TextEncoder, console: { error() {} } }) as Siwe;
  const parsed = new SiweMessage(MESSAGE);
  expect(parsed.address).toBe(ADDRESS);
  expect(parsed.prepareMessage()).toBe(MESSAGE);
  const verified = await parsed.verify({ signature: `0x${"00".repeat(65)}` }, { suppressExceptions: true });
  expect(verified.success).toBe(false);
}, 60_000);

test("any other importer of ethers keeps real ethers", async () => {
  const { modules } = await browserBuild("other-importer", `export { getAddress } from ${JSON.stringify(ethers)};\n`);
  expect(modules.some((id) => ETHERS.test(id))).toBe(true);
}, 60_000);

test("only siwe 3.x is stubbed; another siwe major keeps real ethers", () => {
  expect(isSiwe3Dist(siwe)).toBe(true);
  for (const version of ["2.3.2", "4.0.0"]) {
    const packageDir = path.join(dir, `siwe-${version}`, "node_modules", "siwe");
    mkdirSync(path.join(packageDir, "dist"), { recursive: true });
    writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "siwe", version }));
    const importer = path.join(packageDir, "dist", "siwe.js");
    expect(isSiwe3Dist(importer)).toBe(false);
    const resolveId = siweWithoutEthers().resolveId as (source: string, importer?: string) => string | null;
    expect(resolveId("ethers", importer)).toBeNull();
  }
});
