import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));

test("mounted App completes browser and native interactive sign-in across account handoff", () => {
  const result = spawnSync(process.execPath, ["test", "--isolate", "./test-fixtures/App.auth.fixture.tsx"], {
    cwd: frontendRoot,
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  const output = `${result.stdout}\n${result.stderr}`;
  expect(output).toContain("0 fail");
  expect(output).toMatch(/[1-9]\d* pass/);
}, 15_000);
