// Generate TinyCloud One macOS/Windows desktop icons from the Ceramic & Obsidian brand generator.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "gen-brand-icons.mjs");
const result = spawnSync(process.execPath, [script, "--target", "desktop"], { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
