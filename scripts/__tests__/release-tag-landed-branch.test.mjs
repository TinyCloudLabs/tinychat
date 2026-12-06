import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

const setVersions = (root, version) => {
  for (const [dir, name] of [['desktop', 'exo-desktop'], ['frontend', '@tinychat/frontend'], ['backend', '@tinychat/backend']]) {
    write(root, `${dir}/package.json`, `${JSON.stringify({ name, version, private: true }, null, 2)}\n`);
  }
};

const tag = root => spawnSync(process.execPath, [join(repo, 'scripts/release/tag.mjs'), '--root', root], {
  encoding: 'utf8',
  env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_OUTPUT: '' },
});

// A branch that merged main and then landed on main by fast-forward: the first-parent line of main is now the
// branch's, and the merge commit looks like the one that set the version main's own release commit had set.
function landedBranch(t) {
  const root = mkdtempSync(join(tmpdir(), 'tinychat-tag-landed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Release Test');
  git(root, 'config', 'user.email', 'release-test@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'tag.gpgsign', 'false');
  setVersions(root, '0.1.0');
  commitAll(root, 'baseline versions');

  git(root, 'checkout', '-q', '-b', 'feature');
  write(root, 'bots/src.ts', 'export {};\n');
  const featureWork = commitAll(root, 'feature work');

  git(root, 'checkout', '-q', 'main');
  setVersions(root, '0.1.1');
  const release = commitAll(root, 'stable versions [skip ci]');
  for (const name of ['exo-desktop', '@tinychat/frontend', '@tinychat/backend']) git(root, 'tag', '-a', `${name}@0.1.1`, '-m', name, release);

  git(root, 'checkout', '-q', 'feature');
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge main into the feature branch', 'main');
  const merge = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', 'main');
  git(root, 'merge', '-q', '--ff-only', 'feature');
  return { root, release, merge, featureWork };
}

test('tag.mjs accepts the tags of a version that a landed branch brought in by merging main', t => {
  const { root, release, merge } = landedBranch(t);
  const result = tag(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`exo-desktop@0\\.1\\.1 already tagged at ${release}, brought in by merge ${merge}`));
  assert.match(result.stdout, /^tags=$/m);
  assert.equal(git(root, 'rev-parse', 'refs/tags/exo-desktop@0.1.1^{commit}'), release);
});

test('tag.mjs still fails when the tag of a merged-in version sits on a commit that did not set it', t => {
  const { root, featureWork } = landedBranch(t);
  git(root, 'tag', '-d', 'exo-desktop@0.1.1');
  git(root, 'tag', '-a', 'exo-desktop@0.1.1', '-m', 'wrong', featureWork);
  const result = tag(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Tag exo-desktop@0\.1\.1 points at/);
});
