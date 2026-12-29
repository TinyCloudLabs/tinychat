import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

// Radix checks for a DOM at import time. Start fresh even when another test loaded Radix first.
test("mounted sign-out dialog preserves the save, keep, delete, busy, and retry choices", () => {
  const result = spawnSync(process.execPath, ["test", "--isolate", "./test-fixtures/SignOutConfirmDialog.fixture.tsx"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
    timeout: 10_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  expect(result.error, output).toBeUndefined();
  expect(result.status, output).toBe(0);
  expect(output).toMatch(/^\s*5 pass\s*$/m);
}, 15_000);
