import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));

test("mounted App defers ChatSlot while landing on Feed and latches open on fresh Feed or Chat switch", () => {
  const result = spawnSync(process.execPath, ["test", "--isolate", "./test-fixtures/App.chatSlotDefer.fixture.tsx"], {
    cwd: frontendRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});
