import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));

test("mounted App shows one line and Try again when the account setup was declined, and nothing for any other ending", () => {
  const result = spawnSync(process.execPath, ["test", "--isolate", "./test-fixtures/App.setupDeclined.fixture.tsx"], {
    cwd: frontendRoot,
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  const output = `${result.stdout}\n${result.stderr}`;
  expect(output).toContain("0 fail");
  expect(output).toContain("5 pass");
});
