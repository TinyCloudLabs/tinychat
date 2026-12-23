import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { load as loadYaml } from "js-yaml";

// The "Backend image preflight" job builds and scans the image when a file that decides its packages, or the
// scan itself, changes. These tests run the job's own script against a scratch repository, with docker and the scanner
// replaced by recorders.

const repoRoot = resolve(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");

type Workflow = { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> };
const stepScript = (workflow: string, step: string) => {
  const { jobs } = loadYaml(read(workflow)) as Workflow;
  const run = Object.values(jobs).flatMap((job) => job.steps ?? []).find(({ name }) => name === step)?.run;
  if (!run) throw new Error(`${workflow} has no "${step}" step`);
  return run;
};
const preflight = stepScript(".github/workflows/backend.yml", "Check image changes against the deploy scan before merging");
const deployScan = stepScript(".github/workflows/deploy-backend-phala.yml", "Scan the backend image (trivy)");

const root = mkdtempSync(join(tmpdir(), "image-preflight."));
const repo = join(root, "repo");
const bin = join(root, "bin");
const calls = join(root, "calls");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (...args: string[]) => {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: repo },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const executable = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

let base = "";
beforeAll(() => {
  mkdirSync(repo, { recursive: true });
  git("init", "-q");
  write(".github/scripts/install-security-tool.sh", "true\n");
  write("README.md", "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  executable(join(bin, "docker"), `#!/bin/sh\necho "docker $*" >> "${calls}"\n`);
  executable(join(root, "trivy/trivy"), `#!/bin/sh\necho "trivy $*" >> "${calls}"\n`);
});

function runPreflight(baseSha: string, headSha: string) {
  rmSync(calls, { force: true });
  const { exitCode } = Bun.spawnSync(["bash", "-c", preflight], {
    cwd: repo,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, BASE_SHA: baseSha, HEAD_SHA: headSha },
  });
  const log = existsSync(calls) ? readFileSync(calls, "utf8") : "";
  return { exitCode, built: log.includes("docker build"), scanned: log.includes("trivy image") };
}

function changing(path: string) {
  git("checkout", "-q", "--detach", base);
  // The job runs the scanner install script, so a changed one must still be a script that works.
  write(path, path.endsWith(".sh") ? "true # changed\n" : "changed\n");
  git("add", "-f", path);
  git("commit", "-qm", path);
  return runPreflight(base, git("rev-parse", "HEAD"));
}

/** The manifests of the workspaces the Dockerfile's `bun install` selects. */
function installedManifests() {
  const names = [...read("backend/Dockerfile").matchAll(/--filter\s+(\S+)/g)].map(([, name]) => name);
  const { workspaces } = JSON.parse(read("package.json")) as { workspaces: string[] };
  const manifests = ["package.json", ...workspaces.flatMap((dir) => [...new Bun.Glob(`${dir}/package.json`).scanSync(repoRoot)])];
  return names.map((name) => {
    const manifest = manifests.find((path) => JSON.parse(read(path)).name === name);
    if (!manifest) throw new Error(`No workspace is named ${name}`);
    return manifest;
  });
}

describe("Backend image preflight", () => {
  test.each([
    "backend/Dockerfile",
    ".dockerignore",
    ".trivyignore",
    "bun.lock",
    "patches/example.patch",
    ".github/workflows/backend.yml",
    ".github/scripts/install-security-tool.sh",
  ])("builds and scans when %s changes", (path) => {
    expect(changing(path)).toEqual({ exitCode: 0, built: true, scanned: true });
  });

  test("builds and scans when the manifest of any workspace the image installs changes", () => {
    const manifests = installedManifests();
    expect(manifests).toContain("package.json");
    expect(manifests).toContain("backend/package.json");
    for (const path of manifests) {
      expect({ path, ...changing(path) }).toEqual({ path, exitCode: 0, built: true, scanned: true });
    }
  });

  test.each(["backend/src/index.ts", "frontend/package.json", "bots/bun.lock"])("skips when only %s changes", (path) => {
    expect(changing(path)).toEqual({ exitCode: 0, built: false, scanned: false });
  });

  test("builds and scans when git cannot compare the commits", () => {
    expect(runPreflight("0".repeat(40), base)).toEqual({ exitCode: 0, built: true, scanned: true });
  });

  test("scans the way the deploy does", () => {
    const flags = (script: string) => {
      const command = script.replace(/\\\n\s*/g, " ").split("\n").find((line) => line.includes("/trivy/trivy\" image"));
      // The image name and the checkout that holds the ignore file differ.
      return command?.trim().replace(".scan-policy/", "").split(/\s+/).slice(0, -1);
    };
    expect(flags(preflight)).toContain("--exit-code");
    expect(flags(preflight)).toEqual(flags(deployScan));
  });
});
