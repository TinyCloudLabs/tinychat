import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { load } from "js-yaml";

// TC-4416: ACCOUNT_ERASE_ENABLED reaches the container through the deploy definition, off unless it is the exact value true.
const root = resolve(import.meta.dir, "../../..");
type Step = { name: string; env?: Record<string, string>; run?: string };
type Workflow = { jobs: { deploy: { steps: Step[] } } };
type Compose = { services: Record<string, { environment: Record<string, string> }> };
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const writer = () => (load(read(".github/workflows/deploy-backend-phala.yml")) as Workflow).jobs.deploy.steps.find(step => step.name === "Deploy to Phala Cloud")!;

function writeEnv(temp: string, settings: Record<string, string>) {
  const script = writer().run!.split('echo "::group::Deploy environment keys"')[0]!;
  const path = resolve(temp, "phala-prod.env");
  const env = { HOME: process.env.HOME, TC_HOME: process.env.TC_HOME, RUNNER_TEMP: temp, ENV_FILE: path, ...settings };
  return { result: Bun.spawnSync(["/bin/bash", "-c", script], { cwd: temp, env }), path };
}

test("the deploy definition declares the switch with an off default and the container passes it through", () => {
  expect(writer().env?.ACCOUNT_ERASE_ENABLED).toBe("${{ vars.ACCOUNT_ERASE_ENABLED || 'false' }}");
  const compose = load(read("docker-compose.phala.yml")) as Compose;
  expect(compose.services["tinychat-backend"]!.environment.ACCOUNT_ERASE_ENABLED).toBe("${ACCOUNT_ERASE_ENABLED:-false}");
});

test("the env file carries the switch off by default and on only for a value that was set, and refuses a line break in it", () => {
  const temp = mkdtempSync(resolve(tmpdir(), "account-erase-env-"));
  try {
    const defaults = writeEnv(temp, {});
    expect(defaults.result.exitCode).toBe(0);
    expect(readFileSync(defaults.path, "utf8")).toContain("ACCOUNT_ERASE_ENABLED=false\n");
    expect(writeEnv(temp, { ACCOUNT_ERASE_ENABLED: "true" }).result.exitCode).toBe(0);
    expect(readFileSync(defaults.path, "utf8")).toContain("ACCOUNT_ERASE_ENABLED=true\n");
    for (const newline of ["\n", "\r"]) {
      expect(writeEnv(temp, { ACCOUNT_ERASE_ENABLED: `true${newline}INJECTED=1` }).result.exitCode).not.toBe(0);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
