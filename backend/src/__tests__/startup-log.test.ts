import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("a rejected startup logs its reason and stack on one line", () => {
  const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
  const result = Bun.spawnSync([process.execPath, "run", "--no-env-file", entry], {
    env: { FRONTEND_URL: "not-an-http-url" }, stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  expect(result.exitCode).toBe(1);
  const line = result.stderr.toString().split(/\r?\n/).find(line => line.startsWith("Failed to start TinyChat backend:"));
  expect(line).toContain("Error: FRONTEND_URL must be an HTTP(S) URL");
  expect(line).toMatch(/\bat\b.+cors-origins\.ts:\d+/);
  expect(line).not.toContain("not-an-http-url");
});
