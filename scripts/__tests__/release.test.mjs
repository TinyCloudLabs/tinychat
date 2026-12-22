import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changelogSection, classifyPagesCheckRuns, desktopBundleVersions, explainUnservedHost, hostServesCommit, desktopProduct, planDispatches, setCargoLockVersion, setCargoTomlVersion, stablePlan } from '../release/lib.mjs';

const require = createRequire(import.meta.url);
const eslintAjv = createRequire(realpathSync(require.resolve('eslint/package.json')))('ajv');

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFESTS = [
  'package.json',
  'bun.lock', // Changesets only detects the bun workspace when the lockfile is present
  'packages/core/package.json',
  'packages/client/package.json',
  'packages/server/package.json',
  'frontend/package.json',
  'backend/package.json',
  'test/package.json',
  'desktop/package.json',
  'mobile/package.json',
  'desktop/src-tauri/tauri.conf.json',
  'desktop/src-tauri/Cargo.toml',
  'desktop/src-tauri/Cargo.lock',
  '.changeset/config.json',
  '.changeset/pre.json',
  '.changeset/README.md',
];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tinychat-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

const read = (root, rel) => readFileSync(join(root, rel), 'utf8');
const version = (root, dir) => JSON.parse(read(root, `${dir}/package.json`)).version;

function editJson(root, rel, edit) {
  const value = JSON.parse(read(root, rel));
  edit(value);
  write(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function run(name, args = [], env = {}) {
  return spawnSync(process.execPath, [join(repo, 'scripts/release', name), ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_OUTPUT: '', ALLOW_MAJOR_BETA: '', ...env },
  });
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(root) {
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Release Test');
  git(root, 'config', 'user.email', 'release-test@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'tag.gpgsign', 'false');
}

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

// A copy of this repo's real manifests, Changesets state and desktop version files.
// Normalized to the 0.1.0 baseline in beta pre mode, so tests don't depend on the versions main is at right now.
function manifests(t) {
  const root = tempDir(t);
  for (const rel of MANIFESTS) write(root, rel, read(repo, rel));
  for (const dir of ['desktop', 'frontend', 'backend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = '0.1.0'; });
  write(root, 'desktop/src-tauri/Cargo.toml', setCargoTomlVersion(read(root, 'desktop/src-tauri/Cargo.toml'), '0.1.0'));
  write(root, 'desktop/src-tauri/Cargo.lock', setCargoLockVersion(read(root, 'desktop/src-tauri/Cargo.lock'), '0.1.0'));
  write(root, '.changeset/pre.json', '{\n  "mode": "pre",\n  "tag": "beta"\n}\n');
  return root;
}

const check = (root, ...args) => run('check.mjs', ['--root', root, ...args]);
const changesetFile = (releases, summary = 'Change.') => `---\n${Object.entries(releases).map(([name, type]) => `"${name}": ${type}`).join('\n')}\n---\n\n${summary}\n`;

test('the repository satisfies the release invariants', () => {
  const result = run('check.mjs');
  assert.equal(result.status, 0, result.stderr);
});

test('check passes on a copy of the real manifests, which start in beta pre mode', t => {
  const root = manifests(t);
  assert.deepEqual(JSON.parse(read(root, '.changeset/pre.json')), { mode: 'pre', tag: 'beta' });
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
});

test('a release unit without a version fails (Changesets would silently skip it)', t => {
  const root = manifests(t);
  editJson(root, 'backend/package.json', pkg => delete pkg.version);
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /backend\/package\.json needs an X\.Y\.Z or X\.Y\.Z-beta\.N "version"/);
});

test('beta versions pass, other prerelease channels fail', t => {
  const root = manifests(t);
  editJson(root, 'backend/package.json', pkg => { pkg.version = '0.2.0-beta.3'; });
  assert.equal(check(root).status, 0);
  editJson(root, 'backend/package.json', pkg => { pkg.version = '0.2.0-rc.1'; });
  assert.match(check(root).stderr, /backend\/package\.json needs an X\.Y\.Z or X\.Y\.Z-beta\.N "version"/);
});

test('web and desktop must share one version (fixed group)', t => {
  const root = manifests(t);
  editJson(root, 'frontend/package.json', pkg => { pkg.version = '0.2.0-beta.0'; });
  assert.match(check(root).stderr, /@tinychat\/frontend and exo-desktop share one version/);
});

test('the backend stays on 0.x and never takes a major changeset', t => {
  const root = manifests(t);
  editJson(root, 'backend/package.json', pkg => { pkg.version = '1.0.0'; });
  assert.match(check(root).stderr, /@tinychat\/backend stays on 0\.x, found 1\.0\.0/);

  const again = manifests(t);
  write(again, '.changeset/big-api.md', changesetFile({ '@tinychat/backend': 'major' }));
  write(again, '.changeset/pre/old-api.md', changesetFile({ '@tinychat/backend': 'major' }));
  const result = check(again);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.changeset\/big-api\.md bumps @tinychat\/backend major/);
  assert.match(result.stderr, /\.changeset\/pre\/old-api\.md bumps @tinychat\/backend major/);
});

test('a workspace package that is not private fails', t => {
  const root = manifests(t);
  editJson(root, 'packages/core/package.json', pkg => delete pkg.private);
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/core\/package\.json \(@tinyboilerplate\/core\) must be "private": true/);
});

test('a changeset naming a library or a mix of library and unit fails', t => {
  const root = manifests(t);
  write(root, '.changeset/mixed.md', changesetFile({ '@tinychat/backend': 'patch', '@tinyboilerplate/core': 'patch' }));
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.changeset\/mixed\.md names @tinyboilerplate\/core/);
  assert.doesNotMatch(result.stderr, /names @tinychat\/backend/);
});

test('empty changesets and changesets naming units pass', t => {
  const root = manifests(t);
  write(root, '.changeset/empty.md', '---\n---\n');
  write(root, '.changeset/units.md', "---\n'exo-desktop': minor\n\"@tinychat/frontend\": patch\n---\n\nShip it.\n");
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
});

test('pre mode must use the beta tag', t => {
  const root = manifests(t);
  write(root, '.changeset/pre.json', '{"mode":"pre","tag":"rc"}\n');
  assert.equal(check(root).status, 1);
});

test('a missing, corrupt or reshaped pre.json fails (it would stop every release after merge)', t => {
  const deleted = manifests(t);
  rmSync(join(deleted, '.changeset/pre.json'));
  assert.equal(check(deleted).status, 1);

  const corrupt = manifests(t);
  write(corrupt, '.changeset/pre.json', '{"mode": "pre", "tag": ');
  assert.equal(check(corrupt).status, 1);

  for (const text of ['[]', 'null', '{"mode":"pre","tag":"beta","changesets":[]}', '{"mode":"snapshot","tag":"beta"}']) {
    const reshaped = manifests(t);
    write(reshaped, '.changeset/pre.json', text);
    assert.equal(check(reshaped).status, 1, text);
  }
});

test('a PR that deletes pre.json fails the PR check even with a changeset', t => {
  const root = manifests(t);
  initRepo(root);
  commitAll(root, 'base');
  git(root, 'checkout', '-q', '-b', 'feature');
  rmSync(join(root, '.changeset/pre.json'));
  write(root, '.changeset/quiet.md', '---\n---\n');
  commitAll(root, 'drop pre mode');
  assert.match(check(root, '--since', 'main').stderr, /\.changeset\/pre\.json is missing/);
});

test('the recorded stable plan only exists with exit mode, and exit mode needs it', t => {
  const exitOnly = manifests(t);
  write(exitOnly, '.changeset/pre.json', '{"mode":"exit","tag":"beta"}\n');
  assert.match(check(exitOnly).stderr, /"exit" mode without \.changeset\/release-stable\.json/);

  const planOnly = manifests(t);
  write(planOnly, '.changeset/release-stable.json', '{"versions":{},"changesets":[]}\n');
  assert.match(check(planOnly).stderr, /release-stable\.json only belongs to the Release stable PR/);
});

test('tauri.conf.json must read its version from desktop/package.json', t => {
  const root = manifests(t);
  editJson(root, 'desktop/src-tauri/tauri.conf.json', conf => { conf.version = '0.1.0'; });
  assert.match(check(root).stderr, /tauri\.conf\.json "version" must be "\.\.\/package\.json"/);
});

test('desktop version drift fails, and the sync script fixes exactly the exo-desktop entries', t => {
  const root = manifests(t);
  const lockBefore = read(root, 'desktop/src-tauri/Cargo.lock');
  const tomlBefore = read(root, 'desktop/src-tauri/Cargo.toml');
  for (const dir of ['desktop', 'frontend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = '0.2.0-beta.1'; });

  const drift = check(root);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /Cargo\.toml has exo-desktop 0\.1\.0 but desktop\/package\.json has 0\.2\.0-beta\.1/);
  assert.match(drift.stderr, /Cargo\.lock has exo-desktop 0\.1\.0 but desktop\/package\.json has 0\.2\.0-beta\.1/);

  const sync = run('sync-desktop-version.mjs', ['--root', root]);
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(check(root).status, 0);
  assert.equal(read(root, 'desktop/src-tauri/Cargo.lock'), lockBefore.replace('name = "exo-desktop"\nversion = "0.1.0"', 'name = "exo-desktop"\nversion = "0.2.0-beta.1"'));
  assert.equal(read(root, 'desktop/src-tauri/Cargo.toml'), tomlBefore.replace(/^version = "0\.1\.0"$/m, 'version = "0.2.0-beta.1"'));

  const again = run('sync-desktop-version.mjs', ['--root', root]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '');
});

test('--since requires the branch to add a changeset; an empty one opts out', t => {
  const root = manifests(t);
  initRepo(root);
  commitAll(root, 'base');
  git(root, 'checkout', '-q', '-b', 'feature');
  write(root, 'docs/notes.md', 'notes\n');
  commitAll(root, 'docs only');

  const missing = check(root, '--since', 'main');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No changeset added since main/);

  write(root, '.changeset/quiet-docs.md', '---\n---\n');
  commitAll(root, 'empty changeset');
  const optedOut = check(root, '--since', 'main');
  assert.equal(optedOut.status, 0, optedOut.stderr);
});

test('--since exempts only a PR that just flips pre.json to exit with its plan, whatever its branch name', t => {
  const root = manifests(t);
  initRepo(root);
  commitAll(root, 'base');
  git(root, 'checkout', '-q', '-b', 'any-name');
  write(root, '.changeset/pre.json', '{\n  "mode": "exit",\n  "tag": "beta"\n}\n');
  write(root, '.changeset/release-stable.json', '{"versions":{},"changesets":[]}\n');
  commitAll(root, 'release stable');
  const stable = check(root, '--since', 'main');
  assert.equal(stable.status, 0, stable.stderr);

  write(root, 'frontend/src/app.ts', 'export {};\n');
  commitAll(root, 'sneak in code');
  assert.match(check(root, '--since', 'main').stderr, /No changeset added since main/);
});

test('in the merge queue, the Release stable PR behind an unreleased change fails with the queue\'s remedy', t => {
  const root = manifests(t);
  initRepo(root);
  commitAll(root, 'base');
  git(root, 'checkout', '-q', '-b', 'gh-readonly-queue/main/pr-2');
  // A pull request ahead in the queue (or merged moments before, with its beta still to come) adds a changeset.
  write(root, '.changeset/ahead.md', changesetFile({ '@tinychat/frontend': 'patch' }, 'Ahead in the queue'));
  commitAll(root, 'feat: ahead (#1)');
  write(root, '.changeset/pre.json', '{\n  "mode": "exit",\n  "tag": "beta"\n}\n');
  write(root, '.changeset/release-stable.json', '{"versions":{},"changesets":[]}\n');
  commitAll(root, 'chore(release): release stable (#2)');

  const queued = check(root, '--since', 'main', '--merge-group');
  assert.equal(queued.status, 1);
  assert.match(queued.stderr, /no beta has released \.changeset\/ahead\.md yet/);
  assert.match(queued.stderr, /merge queue group .* must not merge/);
  assert.match(queued.stderr, /queue the PR again/);
  assert.doesNotMatch(queued.stderr, /already merged/);

  // The same tree outside the queue (main after a merge) still names the recovery PR.
  assert.match(check(root, '--since', 'main').stderr, /If the Release stable PR is already merged, open a PR/);
});

test('--since flags a major web/desktop bump that will need a confirmed release', t => {
  const root = manifests(t);
  initRepo(root);
  commitAll(root, 'base');
  git(root, 'checkout', '-q', '-b', 'feature');
  write(root, '.changeset/big.md', changesetFile({ '@tinychat/frontend': 'major' }));
  commitAll(root, 'major web');
  const result = check(root, '--since', 'main');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Major bump for @tinychat\/frontend: .*confirm=major-beta/);
});

test('check-beta-release-plan refuses unreleased majors unless confirmed, ignoring released ones', t => {
  const root = manifests(t);
  write(root, '.changeset/pre/released.md', changesetFile({ '@tinychat/frontend': 'major' }));
  assert.equal(run('check-beta-release-plan.mjs', ['--root', root]).status, 0);

  write(root, '.changeset/new-major.md', changesetFile({ 'exo-desktop': 'major' }));
  const refused = run('check-beta-release-plan.mjs', ['--root', root]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /refuses unconfirmed major bumps: exo-desktop/);

  const confirmed = run('check-beta-release-plan.mjs', ['--root', root], { ALLOW_MAJOR_BETA: 'true' });
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(confirmed.stdout, /Explicit major release confirmed for: exo-desktop/);
});

// tag.mjs: a scratch repo exercising root, merge and squash commits.
function tagRepo(t) {
  const root = tempDir(t);
  initRepo(root);
  for (const [dir, name] of [['desktop', 'exo-desktop'], ['frontend', '@tinychat/frontend'], ['backend', '@tinychat/backend']]) {
    write(root, `${dir}/package.json`, `${JSON.stringify({ name, version: '0.1.0', private: true }, null, 2)}\n`);
  }
  return root;
}

const tag = root => run('tag.mjs', ['--root', root]);
const tagCommit = (cwd, name) => git(cwd, 'rev-parse', `refs/tags/${name}^{commit}`);

test('tag.mjs tags the commit that set each version, across root, merge and squash commits', t => {
  const root = tagRepo(t);
  const baseline = commitAll(root, 'baseline versions');
  write(root, 'README.md', 'later work\n');
  commitAll(root, 'unrelated later commit');

  const first = tag(root);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^tags=exo-desktop@0\.1\.0 @tinychat\/frontend@0\.1\.0 @tinychat\/backend@0\.1\.0$/m);
  for (const name of ['exo-desktop@0.1.0', '@tinychat/frontend@0.1.0', '@tinychat/backend@0.1.0']) assert.equal(tagCommit(root, name), baseline);
  assert.equal(git(root, 'cat-file', '-t', 'refs/tags/exo-desktop@0.1.0'), 'tag');

  // A merged branch sets a beta, followed by more main commits that touch the same file.
  git(root, 'checkout', '-q', '-b', 'side');
  editJson(root, 'desktop/package.json', pkg => { pkg.version = '0.2.0-beta.0'; });
  commitAll(root, 'beta version');
  git(root, 'checkout', '-q', 'main');
  write(root, 'backend/src.ts', 'export {};\n');
  commitAll(root, 'feature on main meanwhile');
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge beta', 'side');
  const merge = git(root, 'rev-parse', 'HEAD');
  editJson(root, 'desktop/package.json', pkg => { pkg.scripts = { dev: 'tauri dev' }; });
  commitAll(root, 'later desktop/package.json edit');

  // A squash-style commit sets a version, then another edit to the same package.json.
  editJson(root, 'frontend/package.json', pkg => { pkg.version = '0.1.1'; });
  const squash = commitAll(root, 'stable versions [skip ci]');
  editJson(root, 'frontend/package.json', pkg => { pkg.dependencies = { react: '^19' }; });
  commitAll(root, 'later frontend/package.json edit');

  const second = tag(root);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(tagCommit(root, 'exo-desktop@0.2.0-beta.0'), merge);
  assert.equal(tagCommit(root, '@tinychat/frontend@0.1.1'), squash);
  assert.match(second.stdout, /@tinychat\/backend@0\.1\.0 already tagged/);

  const third = tag(root);
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /^tags=$/m);
});

test('tag.mjs fails loudly, creating nothing, when an existing tag points at the wrong commit', t => {
  const root = tagRepo(t);
  commitAll(root, 'baseline versions');
  write(root, 'README.md', 'later\n');
  const later = commitAll(root, 'later');
  git(root, 'tag', '-a', '@tinychat/backend@0.1.0', '-m', 'wrong', later);
  const result = tag(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Tag @tinychat\/backend@0\.1\.0 points at/);
  assert.equal(git(root, 'tag', '-l'), '@tinychat/backend@0.1.0');
});

// The whole beta -> stable -> beta cycle with the real Changesets CLI from this repo's node_modules.
test('release cycle: betas with one web/desktop version, the Release stable PR, stable, back to beta', { skip: !existsSync(join(repo, 'node_modules/@changesets/cli')) && 'bun install first' }, t => {
  const root = manifests(t);
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  write(root, '.gitignore', 'node_modules\n');
  write(root, '.changeset/quiet-docs.md', '---\n---\n');
  initRepo(root);
  const baseline = commitAll(root, 'baseline');
  const step = (name, args = [], env) => {
    const result = run(name, ['--root', root, ...args], env);
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  const versions = () => ['desktop', 'frontend', 'backend'].map(dir => version(root, dir));

  // Only an empty changeset: nothing to release, but the 0.1.0 baselines get tagged.
  assert.match(step('version.mjs'), /^channel=none$/m);
  assert.match(step('tag.mjs'), /^tags=exo-desktop@0\.1\.0 @tinychat\/frontend@0\.1\.0 @tinychat\/backend@0\.1\.0$/m);
  assert.equal(tagCommit(root, 'exo-desktop@0.1.0'), baseline);
  assert.match(step('stable-pr.mjs', ['--body', join(root, '..', 'none.md')]), /^open=false$/m);

  // A merged web + API change becomes betas; desktop follows the web version.
  write(root, '.changeset/web-api.md', changesetFile({ '@tinychat/frontend': 'minor', '@tinychat/backend': 'patch' }, 'Web and API change'));
  commitAll(root, 'feat: web and api (#1)');
  assert.match(step('version.mjs'), /^channel=beta$/m);
  assert.deepEqual(versions(), ['0.2.0-beta.0', '0.2.0-beta.0', '0.1.1-beta.0']);
  assert.match(git(root, 'log', '-1', '--format=%s'), /^chore\(release\): beta versions \[skip ci\]$/);
  assert.match(read(root, 'desktop/src-tauri/Cargo.lock'), /name = "exo-desktop"\nversion = "0\.2\.0-beta\.0"/);
  assert.ok(existsSync(join(root, '.changeset/pre/web-api.md')));
  assert.equal(git(root, 'status', '--porcelain'), '');
  const betaCommit = git(root, 'rev-parse', 'HEAD');
  assert.match(step('tag.mjs'), /^tags=exo-desktop@0\.2\.0-beta\.0 @tinychat\/frontend@0\.2\.0-beta\.0 @tinychat\/backend@0\.1\.1-beta\.0$/m);
  assert.equal(tagCommit(root, '@tinychat/backend@0.1.1-beta.0'), betaCommit);
  const betaDispatch = step('dispatch.mjs', ['--channel', 'beta', '--tags', 'exo-desktop@0.2.0-beta.0 @tinychat/frontend@0.2.0-beta.0 @tinychat/backend@0.1.1-beta.0', '--dry-run']);
  assert.doesNotMatch(betaDispatch, /deploy-production/);
  assert.doesNotMatch(betaDispatch, /gh workflow run/); // beta desktop releases are manual
  assert.match(betaDispatch, /^Nothing to dispatch for channel beta/);

  write(root, '.changeset/web-fix.md', changesetFile({ '@tinychat/frontend': 'patch' }, 'Web fix'));
  commitAll(root, 'fix: web (#2)');
  assert.match(step('version.mjs'), /^channel=beta$/m);
  assert.deepEqual(versions(), ['0.2.0-beta.1', '0.2.0-beta.1', '0.1.1-beta.0']);

  // A backend major is rejected before anything is versioned.
  write(root, '.changeset/api-major.md', changesetFile({ '@tinychat/backend': 'major' }));
  commitAll(root, 'feat!: api (#3)');
  assert.match(check(root).stderr, /bumps @tinychat\/backend major/);
  const refused = run('version.mjs', ['--root', root]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /api-major\.md bumps @tinychat\/backend major/);
  assert.deepEqual(versions(), ['0.2.0-beta.1', '0.2.0-beta.1', '0.1.1-beta.0']);
  rmSync(join(root, '.changeset/api-major.md'));
  commitAll(root, 'revert: api major (#4)');

  // The Release stable PR: only pre.json flips, and its body shows the stable plan.
  const body = join(root, '..', 'stable.md');
  assert.match(step('stable-pr.mjs', ['--body', body]), /^open=true$/m);
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(root, 'diff', '--name-only', 'main', 'release/stable'), '.changeset/pre.json\n.changeset/release-stable.json');
  assert.deepEqual(JSON.parse(git(root, 'show', 'release/stable:.changeset/release-stable.json')), {
    versions: { 'exo-desktop': '0.2.0', '@tinychat/frontend': '0.2.0', '@tinychat/backend': '0.1.1' },
    changesets: ['.changeset/pre/quiet-docs.md', '.changeset/pre/web-api.md', '.changeset/pre/web-fix.md'],
  });
  assert.match(read(root, '../stable.md'), /\| `@tinychat\/frontend` \| 0\.2\.0-beta\.1 \| \*\*0\.2\.0\*\* \| minor \|/);
  assert.match(read(root, '../stable.md'), /\| `exo-desktop` \| 0\.2\.0-beta\.1 \| \*\*0\.2\.0\*\* \| minor \|/);
  assert.match(read(root, '../stable.md'), /\| `@tinychat\/backend` \| 0\.1\.1-beta\.0 \| \*\*0\.1\.1\*\* \| patch \|/);
  assert.match(read(root, '../stable.md'), /- Web fix/);
  assert.match(read(root, '../stable.md'), /### exo-desktop@0\.2\.0\n\n- Same release as @tinychat\/frontend/);

  // Race 1: a feature lands on main, then the stale Release stable PR merges before any beta released it.
  git(root, 'switch', '-q', '-c', 'race-fresh', 'main');
  write(root, '.changeset/late.md', changesetFile({ '@tinychat/backend': 'minor' }, 'Late API change'));
  commitAll(root, 'feat: late api (#6)');
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge stale release stable', 'release/stable');
  assert.match(check(root).stderr, /no beta has released \.changeset\/late\.md yet/);
  const refusedStable = run('version.mjs', ['--root', root]);
  assert.equal(refusedStable.status, 1);
  assert.match(refusedStable.stderr, /no beta has released \.changeset\/late\.md yet/);
  assert.deepEqual(versions(), ['0.2.0-beta.1', '0.2.0-beta.1', '0.1.1-beta.0']);
  // The recovery the error describes: back to beta mode, and the late change ships as a beta first.
  write(root, '.changeset/pre.json', '{\n  "mode": "pre",\n  "tag": "beta"\n}\n');
  rmSync(join(root, '.changeset/release-stable.json'));
  write(root, '.changeset/back-to-beta.md', '---\n---\n');
  commitAll(root, 'chore(release): back to beta (#7)');
  assert.match(step('version.mjs'), /^channel=beta$/m);
  assert.deepEqual(versions(), ['0.2.0-beta.1', '0.2.0-beta.1', '0.2.0-beta.1']);

  // Race 2: a beta ships after the Release stable PR was prepared; the PR's recorded plan is now stale.
  git(root, 'switch', '-q', '-c', 'race-stale', 'main');
  write(root, '.changeset/late-fix.md', changesetFile({ '@tinychat/frontend': 'patch' }, 'Late web fix'));
  commitAll(root, 'fix: late web (#8)');
  assert.match(step('version.mjs'), /^channel=beta$/m);
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge stale release stable', 'release/stable');
  assert.match(check(root).stderr, /The Release stable PR is stale/);
  assert.equal(run('version.mjs', ['--root', root]).status, 1);
  assert.deepEqual(versions(), ['0.2.0-beta.2', '0.2.0-beta.2', '0.1.1-beta.0']);
  git(root, 'switch', '-q', 'main');

  // Merging the current Release stable PR releases stable and re-enters beta.
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge release stable (#5)', 'release/stable');
  assert.match(step('version.mjs'), /^channel=stable$/m);
  assert.deepEqual(versions(), ['0.2.0', '0.2.0', '0.1.1']);
  assert.deepEqual(JSON.parse(read(root, '.changeset/pre.json')), { mode: 'pre', tag: 'beta' });
  assert.equal(git(root, 'ls-files', '.changeset/pre', '.changeset/*.md', ':!.changeset/README.md'), '');
  assert.match(read(root, 'frontend/CHANGELOG.md'), /## 0\.2\.0\n/);
  const stableCommit = git(root, 'rev-parse', 'HEAD');
  assert.match(step('tag.mjs'), /^tags=exo-desktop@0\.2\.0 @tinychat\/frontend@0\.2\.0 @tinychat\/backend@0\.1\.1$/m);
  assert.equal(tagCommit(root, 'exo-desktop@0.2.0'), stableCommit);
  const stableDispatch = step('dispatch.mjs', ['--channel', 'stable', '--tags', 'exo-desktop@0.2.0 @tinychat/frontend@0.2.0 @tinychat/backend@0.1.1', '--dry-run']);
  assert.match(stableDispatch, /^gh workflow run deploy-production\.yml --repo \S+ --ref main -f tag=@tinychat\/backend@0\.1\.1 -f backend=true -f web=true$/m);
  assert.match(stableDispatch, /^gh workflow run desktop-release\.yml --repo \S+ --ref main -f tag=exo-desktop@0\.2\.0$/m);
  assert.match(stableDispatch, /^gh workflow run ios-testflight\.yml --repo \S+ --ref main -f mode=upload -f tag=@tinychat\/frontend@0\.2\.0$/m);
  assert.match(stableDispatch, /^gh workflow run mobile-release-android\.yml --repo \S+ --ref main -f tag=@tinychat\/frontend@0\.2\.0$/m);
  assert.equal(stableDispatch.match(/^gh workflow run /gm).length, 4, 'desktop, production, TestFlight and Play internal testing');
  assert.match(step('stable-pr.mjs', ['--body', body]), /^open=false$/m);

  // The next change starts a new beta cycle from the stable versions.
  write(root, '.changeset/next.md', changesetFile({ '@tinychat/backend': 'minor' }, 'Next API'));
  commitAll(root, 'feat: next api (#6)');
  assert.match(step('version.mjs'), /^channel=beta$/m);
  assert.deepEqual(versions(), ['0.2.0', '0.2.0', '0.2.0-beta.0']);
});

// A scoped stable release promotes the web/desktop fixed group while an unrelated backend beta stays pending.
test('frontend+desktop stable promotion leaves backend prerelease pending', {
  skip: !existsSync(join(repo, 'node_modules/@changesets/cli')) && 'bun install first',
}, t => {
  const root = manifests(t);
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  write(root, '.gitignore', 'node_modules\n');
  editJson(root, 'frontend/package.json', pkg => { pkg.version = '0.11.1'; });
  editJson(root, 'desktop/package.json', pkg => { pkg.version = '0.11.1'; });
  editJson(root, 'backend/package.json', pkg => { pkg.version = '0.5.7'; });
  write(root, 'desktop/src-tauri/Cargo.toml', setCargoTomlVersion(read(root, 'desktop/src-tauri/Cargo.toml'), '0.11.1'));
  write(root, 'desktop/src-tauri/Cargo.lock', setCargoLockVersion(read(root, 'desktop/src-tauri/Cargo.lock'), '0.11.1'));
  write(root, '.changeset/home-mobile-zoom.md', changesetFile({ '@tinychat/frontend': 'patch' }, 'Home web fix'));
  write(root, '.changeset/mcp-chat-meeting-tools.md', changesetFile({ '@tinychat/backend': 'minor' }, 'MCP meetings'));
  initRepo(root);
  commitAll(root, 'stable baseline versions');
  const step = (name, args = []) => {
    const result = run(name, ['--root', root, ...args]);
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  const versions = () => ['desktop', 'frontend', 'backend'].map(dir => version(root, dir));

  assert.match(step('version.mjs'), /^channel=beta$/m);
  assert.deepEqual(versions(), ['0.11.2-beta.0', '0.11.2-beta.0', '0.6.0-beta.0']);
  const betaCommit = git(root, 'rev-parse', 'HEAD');
  assert.ok(existsSync(join(root, '.changeset/pre/home-mobile-zoom.md')));
  assert.ok(existsSync(join(root, '.changeset/pre/mcp-chat-meeting-tools.md')));
  write(root, '.changeset/pre.json', '{\n  "mode": "pre",\n  "tag": "beta",\n  "stableScope": "frontend-desktop"\n}\n');
  commitAll(root, 'select frontend desktop stable promotion');
  assert.match(step('tag.mjs'), /^tags=exo-desktop@0\.11\.2-beta\.0 @tinychat\/frontend@0\.11\.2-beta\.0 @tinychat\/backend@0\.6\.0-beta\.0$/m);
  assert.equal(tagCommit(root, '@tinychat/backend@0.6.0-beta.0'), betaCommit);
  const initialCheck = check(root);
  assert.equal(initialCheck.status, 0, initialCheck.stderr);

  const body = join(root, '..', 'scoped-stable.md');
  assert.match(step('stable-pr.mjs', ['--body', body]), /^open=true$/m);
  assert.deepEqual(JSON.parse(git(root, 'show', 'release/stable:.changeset/release-stable.json')), {
    scope: 'frontend-desktop',
    versions: { 'exo-desktop': '0.11.2', '@tinychat/frontend': '0.11.2' },
    changesets: ['.changeset/pre/home-mobile-zoom.md'],
    pending: {
      versions: { '@tinychat/backend': '0.6.0-beta.0' },
      changesets: ['.changeset/pre/mcp-chat-meeting-tools.md'],
    },
  });
  git(root, 'switch', '-q', 'release/stable');
  const planCheck = check(root, '--since', 'main');
  assert.equal(planCheck.status, 0, planCheck.stderr);
  const planPath = '.changeset/release-stable.json';
  const originalPlan = read(root, planPath);
  const tamperedPlan = JSON.parse(originalPlan);
  tamperedPlan.pending.changesets = [];
  write(root, planPath, `${JSON.stringify(tamperedPlan, null, 2)}\n`);
  const stalePlanCheck = check(root, '--since', 'main');
  assert.equal(stalePlanCheck.status, 1);
  write(root, planPath, originalPlan);
  git(root, 'switch', '-q', 'main');
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge scoped Release stable', 'release/stable');
  assert.match(step('version.mjs'), /^channel=stable$/m);
  assert.deepEqual(versions(), ['0.11.2', '0.11.2', '0.6.0-beta.0']);
  assert.deepEqual(JSON.parse(read(root, '.changeset/pre.json')), { mode: 'pre', tag: 'beta' });
  assert.ok(existsSync(join(root, '.changeset/pre/mcp-chat-meeting-tools.md')));
  assert.equal(existsSync(join(root, '.changeset/pre/home-mobile-zoom.md')), false);
  assert.equal(check(root).status, 0, check(root).stderr);

  assert.match(step('tag.mjs'), /^tags=exo-desktop@0\.11\.2 @tinychat\/frontend@0\.11\.2$/m);
  const dispatch = step('dispatch.mjs', [
    '--channel', 'stable',
    '--tags', 'exo-desktop@0.11.2 @tinychat/frontend@0.11.2',
    '--dry-run',
  ]);
  assert.match(dispatch, /^gh workflow run deploy-production\.yml .* -f tag=@tinychat\/frontend@0\.11\.2 -f backend=false -f web=true$/m);
  assert.doesNotMatch(dispatch, /@tinychat\/backend@/);
  assert.match(dispatch, /^gh workflow run desktop-release\.yml .* -f tag=exo-desktop@0\.11\.2$/m);
  assert.match(dispatch, /^gh workflow run ios-testflight\.yml .* --ref main -f mode=upload -f tag=@tinychat\/frontend@0\.11\.2$/m);
  assert.match(dispatch, /^gh workflow run mobile-release-android\.yml .* --ref main -f tag=@tinychat\/frontend@0\.11\.2$/m);

  assert.match(step('stable-pr.mjs', ['--body', body]), /^open=true$/m);
  assert.deepEqual(JSON.parse(git(root, 'show', 'release/stable:.changeset/release-stable.json')), {
    versions: { '@tinychat/backend': '0.6.0' },
    changesets: ['.changeset/pre/mcp-chat-meeting-tools.md'],
  });
});

test('frontend+desktop scope refuses a changeset spanning backend and frontend', t => {
  const root = manifests(t);
  editJson(root, 'frontend/package.json', pkg => { pkg.version = '0.2.0-beta.0'; });
  editJson(root, 'desktop/package.json', pkg => { pkg.version = '0.2.0-beta.0'; });
  editJson(root, 'backend/package.json', pkg => { pkg.version = '0.1.1-beta.0'; });
  write(root, '.changeset/pre/mixed.md', changesetFile({
    '@tinychat/frontend': 'patch',
    '@tinychat/backend': 'patch',
  }));
  assert.throws(() => stablePlan(root, 'frontend-desktop'));
});

// Production deploys: only stable releases, backend first, then web.
test('planDispatches deploys production only for stable tags, backend then web', () => {
  const deploys = (channel, tags) => planDispatches({ channel, tags }).filter(({ workflow }) => workflow === 'deploy-production.yml');
  assert.deepEqual(deploys('stable', ['exo-desktop@0.2.0', '@tinychat/frontend@0.2.0', '@tinychat/backend@0.1.1']), [{
    workflow: 'deploy-production.yml',
    ref: 'main',
    inputs: { tag: '@tinychat/backend@0.1.1', backend: 'true', web: 'true' },
    tags: ['@tinychat/backend@0.1.1', '@tinychat/frontend@0.2.0'],
  }]);
  assert.deepEqual(deploys('stable', ['exo-desktop@0.3.0', '@tinychat/frontend@0.3.0']).map(({ ref, inputs }) => ({ ref, inputs })),
    [{ ref: 'main', inputs: { tag: '@tinychat/frontend@0.3.0', backend: 'false', web: 'true' } }]);
  assert.deepEqual(deploys('stable', ['@tinychat/backend@0.1.2']).map(({ inputs }) => inputs), [{ tag: '@tinychat/backend@0.1.2', backend: 'true', web: 'false' }]);
  // Betas, and the 0.1.0 baseline tags of the first run (channel "none"), never deploy.
  assert.deepEqual(deploys('beta', ['@tinychat/frontend@0.2.0-beta.1', '@tinychat/backend@0.1.1-beta.0']), []);
  assert.deepEqual(deploys('none', ['exo-desktop@0.1.0', '@tinychat/frontend@0.1.0', '@tinychat/backend@0.1.0']), []);
  assert.throws(() => planDispatches({ channel: 'rc', tags: [] }), /Unknown release channel/);
});

// Mobile: TestFlight and Play internal testing for every new stable @tinychat/frontend tag, from main, on that tag.
test('planDispatches starts TestFlight and Play internal testing for a new stable web tag only', () => {
  const mobile = (channel, tags) => planDispatches({ channel, tags })
    .filter(({ workflow }) => ['ios-testflight.yml', 'mobile-release-android.yml'].includes(workflow));
  assert.deepEqual(mobile('stable', ['exo-desktop@0.2.0', '@tinychat/frontend@0.2.0', '@tinychat/backend@0.1.1']), [
    { workflow: 'ios-testflight.yml', ref: 'main', inputs: { mode: 'upload', tag: '@tinychat/frontend@0.2.0' }, tags: ['@tinychat/frontend@0.2.0'] },
    { workflow: 'mobile-release-android.yml', ref: 'main', inputs: { tag: '@tinychat/frontend@0.2.0' }, tags: ['@tinychat/frontend@0.2.0'] },
  ]);
  assert.deepEqual(mobile('stable', ['exo-desktop@0.11.2', '@tinychat/frontend@0.11.2']).map(({ workflow, inputs }) => `${workflow} ${JSON.stringify(inputs)}`), [
    'ios-testflight.yml {"mode":"upload","tag":"@tinychat/frontend@0.11.2"}',
    'mobile-release-android.yml {"tag":"@tinychat/frontend@0.11.2"}',
  ]);
  // The four stable targets of one web/desktop release, in dispatch order.
  assert.deepEqual(planDispatches({ channel: 'stable', tags: ['exo-desktop@0.3.0', '@tinychat/frontend@0.3.0'] }).map(({ workflow }) => workflow),
    ['desktop-release.yml', 'deploy-production.yml', 'ios-testflight.yml', 'mobile-release-android.yml']);
  // Backend-only stable runs, betas and the 0.1.0 baseline (channel "none") start no mobile release.
  assert.deepEqual(mobile('stable', ['@tinychat/backend@0.1.2']), []);
  assert.deepEqual(mobile('stable', ['@tinychat/backend@0.1.2', '@tinychat/frontend@0.3.0-beta.1']), []);
  assert.deepEqual(mobile('beta', ['exo-desktop@0.3.0-beta.1', '@tinychat/frontend@0.3.0-beta.1', '@tinychat/backend@0.1.2-beta.0']), []);
  assert.deepEqual(mobile('none', ['exo-desktop@0.1.0', '@tinychat/frontend@0.1.0', '@tinychat/backend@0.1.0']), []);
});

test('dispatch.mjs starts the mobile releases on main with the stable web tag', t => {
  const root = tagRepo(t);
  const stable = commitAll(root, 'versions');
  for (const name of ['exo-desktop@0.2.0', '@tinychat/frontend@0.2.0']) git(root, 'tag', '-a', name, '-m', name, stable);
  const result = run('dispatch.mjs', ['--root', root, '--channel', 'stable', '--tags', 'exo-desktop@0.2.0 @tinychat/frontend@0.2.0', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^gh workflow run ios-testflight\.yml --repo \S+ --ref main -f mode=upload -f tag=@tinychat\/frontend@0\.2\.0$/m);
  assert.match(result.stdout, /^gh workflow run mobile-release-android\.yml --repo \S+ --ref main -f tag=@tinychat\/frontend@0\.2\.0$/m);
  // A web tag that does not exist stops every dispatch.
  const missing = run('dispatch.mjs', ['--root', root, '--channel', 'stable', '--tags', '@tinychat/frontend@0.2.1', '--dry-run']);
  assert.notEqual(missing.status, 0);
  assert.doesNotMatch(missing.stdout, /gh workflow run/);
});

test('dispatch.mjs refuses a production deploy whose stable tags are on different commits', t => {
  const root = tagRepo(t);
  const first = commitAll(root, 'versions');
  git(root, 'tag', '-a', '@tinychat/backend@0.1.1', '-m', 'backend', first);
  write(root, 'README.md', 'later\n');
  const later = commitAll(root, 'later');
  git(root, 'tag', '-a', '@tinychat/frontend@0.2.0', '-m', 'frontend', later);
  const result = run('dispatch.mjs', ['--root', root, '--channel', 'stable', '--tags', '@tinychat/frontend@0.2.0 @tinychat/backend@0.1.1', '--dry-run']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must all tag one commit/);
  assert.doesNotMatch(result.stdout, /gh workflow run/);
});

test('pages-production-commit.mjs deploys the exact target tree as a fast-forward of production', t => {
  const root = tagRepo(t);
  const old = commitAll(root, 'old release');
  git(root, 'branch', 'production', old);
  write(root, 'frontend/src/app.ts', 'export const v = 2;\n');
  const target = commitAll(root, 'chore(release): stable versions [skip ci]');
  const make = args => run('pages-production-commit.mjs', ['--root', root, '--production', 'refs/heads/production', '--main', 'main', ...args]);

  const result = make(['--label', '@tinychat/frontend@0.2.0', '--body', 'Run https://example.invalid/run']);
  assert.equal(result.status, 0, result.stderr);
  const commit = /^commit=([0-9a-f]{40})$/m.exec(result.stdout)[1];
  assert.match(result.stdout, new RegExp(`^previous=${old}$`, 'm'));
  assert.equal(git(root, 'rev-parse', `${commit}^{tree}`), git(root, 'rev-parse', `${target}^{tree}`));
  assert.equal(git(root, 'log', '-1', '--format=%P', commit), `${old} ${target}`);
  assert.equal(git(root, 'log', '-1', '--format=%B', commit), `deploy(web): @tinychat/frontend@0.2.0\n\nSource: ${target}\nRun https://example.invalid/run`);
  git(root, 'merge-base', '--is-ancestor', 'production', commit);

  // Rolling back to an older release is also a fast-forward commit with that release's tree.
  git(root, 'branch', '-f', 'production', commit);
  const rollback = make(['--target', old, '--label', 'hotfix']);
  assert.equal(rollback.status, 0, rollback.stderr);
  const back = /^commit=([0-9a-f]{40})$/m.exec(rollback.stdout)[1];
  assert.equal(git(root, 'rev-parse', `${back}^{tree}`), git(root, 'rev-parse', `${old}^{tree}`));
  assert.equal(git(root, 'log', '-1', '--format=%P', back), `${commit} ${old}`);

  // An out-of-band push (not a deploy commit, not from main) is refused.
  git(root, 'checkout', '-q', '-b', 'rogue', back);
  write(root, 'frontend/src/app.ts', 'export const v = "rogue";\n');
  const rogue = commitAll(root, 'deploy(web): looks official');
  git(root, 'checkout', '-q', 'main');
  git(root, 'branch', '-f', 'production', rogue);
  const refused = make(['--label', 'x']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /pushed out of band/);

  git(root, 'branch', '-D', 'production');
  const missing = make(['--label', 'x']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /refs\/heads\/production does not exist.*Cloudflare Pages production branch/);
});

// Real Cloudflare Pages check-run summaries (production f33cd32, preview 9545f4b), trimmed.
const PAGES_COMMIT = 'f33cd32'.padEnd(40, '0');
const pagesRun = (id, fields) => ({ id, head_sha: PAGES_COMMIT, name: 'Cloudflare Pages', app: { slug: 'cloudflare-workers-and-pages' }, details_url: `https://dash.cloudflare.com/${id}`, ...fields });
const PRODUCTION_SUMMARY = "<table><tr><td><strong>Latest commit:</strong> </td><td>\n<code>f33cd32</code>\n</td></tr>\n<tr><td><strong>Status:</strong></td><td>&nbsp;✅&nbsp; Deploy successful!</td></tr>\n<tr><td><strong>Preview URL:</strong></td><td>\n<a href='https://465be04b.tinychat-4jq.pages.dev'>https://465be04b.tinychat-4jq.pages.dev</a>\n</td></tr>\n</table>";
const PREVIEW_SUMMARY = PRODUCTION_SUMMARY.replace('</table>', "<tr><td><strong>Branch Preview URL:</strong></td><td>\n<a href='https://production.tinychat-4jq.pages.dev'>https://production.tinychat-4jq.pages.dev</a>\n</td></tr>\n</table>");

test('classifyPagesCheckRuns tells a live production deploy from waiting, failed and preview builds', () => {
  assert.deepEqual(classifyPagesCheckRuns([], PAGES_COMMIT), { state: 'waiting' });
  assert.deepEqual(classifyPagesCheckRuns([pagesRun(1, { status: 'in_progress', conclusion: null })], PAGES_COMMIT), { state: 'waiting' });

  const production = classifyPagesCheckRuns([pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } })], PAGES_COMMIT);
  assert.equal(production.state, 'production');
  assert.equal(production.deploymentUrl, 'https://465be04b.tinychat-4jq.pages.dev');
  assert.equal(production.detailsUrl, 'https://dash.cloudflare.com/1');

  assert.equal(classifyPagesCheckRuns([pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PREVIEW_SUMMARY } })], PAGES_COMMIT).state, 'preview');
  const failed = classifyPagesCheckRuns([pagesRun(1, { status: 'completed', conclusion: 'failure', output: { title: 'Build failed', summary: '' } })], PAGES_COMMIT);
  assert.equal(failed.state, 'failed');
  assert.match(failed.reason, /failure: Build failed/);
});

test('classifyPagesCheckRuns ignores other check names, apps and SHAs for success and failure', () => {
  for (const fields of [{ name: 'Other check' }, { app: { slug: 'other' } }, { head_sha: 'a'.repeat(40) }]) {
    for (const conclusion of ['success', 'failure']) {
      const other = pagesRun(2, { ...fields, status: 'completed', conclusion, output: { summary: PREVIEW_SUMMARY } });
      assert.deepEqual(classifyPagesCheckRuns([other], PAGES_COMMIT), { state: 'waiting' });
      const result = classifyPagesCheckRuns([
        pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } }),
        other,
      ], PAGES_COMMIT);
      assert.equal(result.state, 'production');
      assert.equal(result.detailsUrl, 'https://dash.cloudflare.com/1');
    }
  }
});

test('classifyPagesCheckRuns accepts success with cancelled or unfinished duplicates in either order', () => {
  for (const duplicate of [
    { status: 'completed', conclusion: 'cancelled' },
    { status: 'in_progress', conclusion: null },
    { status: 'queued', conclusion: null },
  ]) {
    for (const successId of [1, 3]) {
      const result = classifyPagesCheckRuns([
        pagesRun(2, duplicate),
        pagesRun(successId, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } }),
      ], PAGES_COMMIT);
      assert.equal(result.state, 'production');
      assert.equal(result.detailsUrl, `https://dash.cloudflare.com/${successId}`);
    }
  }
});

test('classifyPagesCheckRuns lets only the newest completed noncancelled attempt decide', () => {
  for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'stale', 'neutral', 'skipped', null]) {
    for (const failedId of [1, 3]) {
      for (const reverse of [false, true]) {
        const runs = [
          pagesRun(2, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } }),
          pagesRun(failedId, { status: 'completed', conclusion, output: { title: 'Build failed' } }),
        ];
        const result = classifyPagesCheckRuns(reverse ? runs.reverse() : runs, PAGES_COMMIT);
        if (failedId < 2) {
          assert.equal(result.state, 'production');
          assert.equal(result.detailsUrl, 'https://dash.cloudflare.com/2');
          assert.deepEqual(result.supersededFailures, [{ id: failedId, conclusion }]);
        } else {
          assert.equal(result.state, 'failed');
          assert.equal(result.reason, `${conclusion}: Build failed`);
          assert.equal(result.detailsUrl, `https://dash.cloudflare.com/${failedId}`);
        }
      }
    }
  }
});

test('classifyPagesCheckRuns orders creation IDs, not late completion timestamps', () => {
  for (const olderConclusion of ['success', 'failure']) {
    for (const newerConclusion of ['success', 'failure']) {
      const older = pagesRun(1, { status: 'completed', conclusion: olderConclusion, completed_at: '2026-11-20T12:00:00Z', output: { summary: PREVIEW_SUMMARY } });
      const newer = pagesRun(2, { status: 'completed', conclusion: newerConclusion, completed_at: '2026-11-20T11:00:00Z', output: { summary: PRODUCTION_SUMMARY } });
      for (const runs of [[older, newer], [newer, older]]) {
        const result = classifyPagesCheckRuns(runs, PAGES_COMMIT);
        assert.equal(result.state, newerConclusion === 'success' ? 'production' : 'failed');
        assert.equal(result.detailsUrl, newer.details_url);
      }
    }
  }
});

test('classifyPagesCheckRuns waits only for newer unfinished attempts after a completed failure', () => {
  const failure = pagesRun(2, { status: 'completed', conclusion: 'failure' });
  for (const status of ['queued', 'in_progress']) {
    for (const retryId of [1, 3]) {
      const retry = pagesRun(retryId, { status, conclusion: null });
      for (const runs of [[failure, retry], [retry, failure]]) {
        assert.equal(classifyPagesCheckRuns(runs, PAGES_COMMIT).state, retryId > 2 ? 'waiting' : 'failed');
      }
    }
    for (const fields of [{ name: 'Other check' }, { app: { slug: 'other' } }, { head_sha: 'a'.repeat(40) }]) {
      assert.equal(classifyPagesCheckRuns([failure, pagesRun(3, { ...fields, status, conclusion: null })], PAGES_COMMIT).state, 'failed');
    }
  }
  assert.equal(classifyPagesCheckRuns([failure, pagesRun(3, { status: 'completed', conclusion: 'cancelled' })], PAGES_COMMIT).state, 'failed');
});

test('classifyPagesCheckRuns refuses missing, invalid and tied IDs in matching noncancelled attempts', () => {
  const success = pagesRun(2, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } });
  for (const id of [undefined, null, '3', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    for (const status of ['completed', 'queued']) {
      const invalid = pagesRun(id, { status, conclusion: status === 'completed' ? 'failure' : null });
      for (const runs of [[success, invalid], [invalid, success], [invalid]]) {
        const result = classifyPagesCheckRuns(runs, PAGES_COMMIT);
        assert.equal(result.state, 'failed');
        assert.match(result.reason, /invalid or missing check-run ID/);
      }
      assert.equal(classifyPagesCheckRuns([success, { ...invalid, conclusion: 'cancelled' }], PAGES_COMMIT).state, 'production');
      assert.equal(classifyPagesCheckRuns([success, { ...invalid, app: { slug: 'other' } }], PAGES_COMMIT).state, 'production');
    }
  }
  for (const status of ['completed', 'queued']) {
    const tied = pagesRun(2, { status, conclusion: status === 'completed' ? 'failure' : null });
    for (const runs of [[success, tied], [tied, success]]) {
      const result = classifyPagesCheckRuns(runs, PAGES_COMMIT);
      assert.equal(result.state, 'failed');
      assert.match(result.reason, /duplicate check-run ID 2/);
    }
    assert.equal(classifyPagesCheckRuns([success, { ...tied, conclusion: 'cancelled' }], PAGES_COMMIT).state, 'production');
  }
});

test('classifyPagesCheckRuns returns every superseded nonsuccess, even before a newer failure or pending retry', () => {
  const older = [
    pagesRun(1, { status: 'completed', conclusion: 'timed_out' }),
    pagesRun(2, { status: 'completed', conclusion: 'failure' }),
    pagesRun(3, { status: 'completed', conclusion: 'cancelled' }),
  ];
  for (const conclusion of ['success', 'failure']) {
    const latest = pagesRun(4, { status: 'completed', conclusion, output: { summary: PRODUCTION_SUMMARY } });
    for (const pending of [[], [pagesRun(5, { status: 'queued', conclusion: null })]]) {
      const result = classifyPagesCheckRuns([older[1], latest, older[2], ...pending, older[0]], PAGES_COMMIT);
      assert.equal(result.state, conclusion === 'success' ? 'production' : pending.length ? 'waiting' : 'failed');
      assert.deepEqual(result.supersededFailures, [
        ...(conclusion !== 'success' && pending.length ? [{ id: 4, conclusion }] : []),
        { id: 2, conclusion: 'failure' }, { id: 1, conclusion: 'timed_out' },
      ]);
    }
  }
});

test('classifyPagesCheckRuns never treats cancellation or an unfinished success as a successful build', () => {
  for (const fields of [
    { status: 'completed', conclusion: 'cancelled' },
    { status: 'in_progress', conclusion: 'success' },
    { status: 'queued', conclusion: null },
  ]) {
    assert.deepEqual(classifyPagesCheckRuns([pagesRun(1, { ...fields, output: { summary: PRODUCTION_SUMMARY } })], PAGES_COMMIT), { state: 'waiting' });
    assert.deepEqual(classifyPagesCheckRuns([
      pagesRun(2, { status: 'completed', conclusion: 'cancelled' }),
      pagesRun(1, { ...fields, output: { summary: PRODUCTION_SUMMARY } }),
    ], PAGES_COMMIT), { state: 'waiting' });
  }
});

test('classifyPagesCheckRuns uses the newest successful deployment, never an older production result', () => {
  const production = pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } });
  const preview = pagesRun(2, { status: 'completed', conclusion: 'success', output: { summary: PREVIEW_SUMMARY } });
  const cancelled = pagesRun(3, { status: 'completed', conclusion: 'cancelled' });
  assert.deepEqual(classifyPagesCheckRuns([preview, cancelled, production], PAGES_COMMIT), {
    state: 'preview', detailsUrl: preview.details_url,
  });

  const summary = PRODUCTION_SUMMARY.replaceAll('465be04b', 'new-build');
  const latest = pagesRun(4, { status: 'completed', conclusion: 'success', output: { summary } });
  const result = classifyPagesCheckRuns([latest, preview, production], PAGES_COMMIT);
  assert.equal(result.state, 'production');
  assert.equal(result.deploymentUrl, 'https://new-build.tinychat-4jq.pages.dev');
  assert.equal(result.detailsUrl, latest.details_url);
});

test('classifyPagesCheckRuns fails closed when the newest successful run has no deployment URL', () => {
  const result = classifyPagesCheckRuns([
    pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } }),
    pagesRun(2, { status: 'completed', conclusion: 'success' }),
  ], PAGES_COMMIT);
  assert.equal(result.state, 'failed');
  assert.match(result.reason, /no deployment URL/);
  assert.equal(result.detailsUrl, 'https://dash.cloudflare.com/2');
});

test('classifyPagesCheckRuns validates only the newest completed success after superseding failures', () => {
  for (const summary of [PREVIEW_SUMMARY, '']) {
    const result = classifyPagesCheckRuns([
      pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } }),
      pagesRun(3, { status: 'completed', conclusion: 'success', output: { summary } }),
      pagesRun(2, { status: 'completed', conclusion: 'failure' }),
    ], PAGES_COMMIT);
    assert.equal(result.state, summary ? 'preview' : 'failed');
    assert.equal(result.detailsUrl, 'https://dash.cloudflare.com/3');
    if (!summary) assert.match(result.reason, /no deployment URL/);
    assert.deepEqual(result.supersededFailures, [{ id: 2, conclusion: 'failure' }]);
  }
});

test('pages-production-verify accepts a newer production success across API pages and logs each superseded failure on stderr', t => {
  const root = tempDir(t);
  const pages = [
    { check_runs: [pagesRun(200, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } })] },
    { check_runs: [pagesRun(1, { status: 'completed', conclusion: 'failure', output: { title: 'Older build failed' } })] },
    { check_runs: [pagesRun(3, { status: 'completed', conclusion: 'cancelled' }), pagesRun(2, { status: 'completed', conclusion: 'timed_out' })] },
  ];
  write(root, 'gh', `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[1].includes('/git/ref/heads/production')) {
  console.log(${JSON.stringify(PAGES_COMMIT)});
} else {
  const pages = ${JSON.stringify(pages)};
  const endpoint = new URL(args[1], 'https://api.github.com/');
  if (endpoint.pathname !== '/repos/TinyCloudLabs/tinychat/commits/${PAGES_COMMIT}/check-runs' || endpoint.searchParams.get('filter') !== 'all' || endpoint.searchParams.get('per_page') !== '100' || !args.includes('--paginate') || !args.includes('--slurp')) process.exit(1);
  console.log(JSON.stringify(pages));
}
`);
  write(root, 'fetch.mjs', `
globalThis.fetch = async url => {
  if (!['https://465be04b.tinychat-4jq.pages.dev/?deploy=${PAGES_COMMIT}', 'https://production.invalid/?deploy=${PAGES_COMMIT}'].includes(String(url))) throw new Error('Unexpected fetch: ' + url);
  return new Response('<html>production deployment</html>');
};
`);
  chmodSync(join(root, 'gh'), 0o755);
  const result = run('pages-production-verify.mjs', ['--commit', PAGES_COMMIT, '--url', 'https://production.invalid', '--build-minutes=-1'], {
    PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: 'TinyCloudLabs/tinychat',
    NODE_OPTIONS: `--import=${join(root, 'fetch.mjs')}`, GITHUB_STEP_SUMMARY: '',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Cloudflare Pages on .*: production/);
  assert.match(result.stdout, /After verifying the web hosts: production is at/);
  assert.match(result.stdout, /Web: https:\/\/production.invalid serves Cloudflare Pages deployment https:\/\/465be04b.tinychat-4jq.pages.dev/);
  assert.doesNotMatch(result.stdout, /superseded|failure|timed_out/);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    'Cloudflare Pages superseded check-run 2: timed_out',
    'Cloudflare Pages superseded check-run 1: failure',
  ]);
});

test('pages-production-verify refuses a newer failed attempt on a later API page', t => {
  const root = tempDir(t);
  const pages = [
    { check_runs: [pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } })] },
    { check_runs: [pagesRun(200, { status: 'completed', conclusion: 'failure', output: { title: 'Newest build failed' } })] },
  ];
  write(root, 'gh', `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(args[1].includes('/git/ref/heads/production') ? ${JSON.stringify(PAGES_COMMIT)} : JSON.stringify(${JSON.stringify(pages)}));
`);
  chmodSync(join(root, 'gh'), 0o755);
  const result = run('pages-production-verify.mjs', ['--commit', PAGES_COMMIT, '--url', 'https://production.invalid', '--build-minutes=-1'], {
    PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: 'TinyCloudLabs/tinychat',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cloudflare Pages build failed \(failure: Newest build failed\)/);
  assert.match(result.stderr, /https:\/\/dash.cloudflare.com\/200/);
});

test('pages-production-verify keeps a newer unfinished retry waiting until the existing build deadline', t => {
  const root = tempDir(t);
  const pages = [
    { check_runs: [pagesRun(2, { status: 'in_progress', conclusion: null })] },
    { check_runs: [pagesRun(1, { status: 'completed', conclusion: 'failure' })] },
  ];
  write(root, 'gh', `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(args[1].includes('/git/ref/heads/production') ? ${JSON.stringify(PAGES_COMMIT)} : JSON.stringify(${JSON.stringify(pages)}));
`);
  chmodSync(join(root, 'gh'), 0o755);
  const result = run('pages-production-verify.mjs', ['--commit', PAGES_COMMIT, '--url', 'https://production.invalid', '--build-minutes=-1'], {
    PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: 'TinyCloudLabs/tinychat',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Cloudflare Pages on .*: waiting/);
  assert.match(result.stderr, /No finished Cloudflare Pages check run/);
  assert.match(result.stderr, /Cloudflare Pages superseded check-run 1: failure/);
  assert.doesNotMatch(result.stderr, /Cloudflare Pages build failed/);
});

test('pages-production-verify waits for a check at minute 23 and still requires every host and the final branch tip', t => {
  const root = tempDir(t);
  const success = pagesRun(1, { status: 'completed', conclusion: 'success', output: { summary: PRODUCTION_SUMMARY } });
  // Only the verifier subprocess sees this clock, fake GitHub CLI and fake web hosts.
  write(root, 'slow-pages.mjs', `
import childProcess from 'node:child_process';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
const commit = '${PAGES_COMMIT}';
const scenario = process.env.PAGES_SCENARIO;
let elapsed = 0;
Date.now = () => elapsed;
timers.setTimeout = async ms => {
  elapsed += ms;
  if (elapsed > 31 * 60_000) throw new Error('Unbounded wait');
};
childProcess.spawnSync = (command, args) => {
  if (command !== 'gh') throw new Error('Unexpected command');
  if (args[1].endsWith('/git/ref/heads/production')) {
    return { status: 0, stdout: scenario === 'moved' && elapsed > 0 ? 'a'.repeat(40) : commit };
  }
  if (!args[1].includes('/commits/' + commit + '/check-runs?')) throw new Error('Unexpected endpoint');
  const ready = elapsed >= 23 * 60_000 && scenario !== 'timeout';
  return { status: 0, stdout: JSON.stringify([{ check_runs: ready ? [${JSON.stringify(success)}] : [] }]) };
};
syncBuiltinESMExports();
globalThis.fetch = async url => {
  const { host, searchParams } = new URL(url);
  if (searchParams.get('deploy') !== commit) throw new Error('Wrong commit');
  if (host === 'legacy.invalid' || host === 'home.invalid') {
    return Response.json({ commit: scenario === 'stale' && host === 'home.invalid' ? 'b'.repeat(40) : commit });
  }
  return new Response('<html>production deployment</html>');
};
`);
  const verify = (scenario, ...extra) => run('pages-production-verify.mjs', [
    '--commit', PAGES_COMMIT, '--url', 'https://production.invalid', '--also-host', 'legacy.invalid', '--also-host', 'home.invalid', ...extra,
  ], {
    NODE_OPTIONS: `--import=${join(root, 'slow-pages.mjs')}`, GITHUB_REPOSITORY: 'TinyCloudLabs/tinychat',
    GITHUB_STEP_SUMMARY: '', PAGES_SCENARIO: scenario,
  });
  const delayed = verify('delayed');
  assert.equal(delayed.status, 0, delayed.stderr);
  assert.match(delayed.stdout, /legacy\.invalid serves the same commit; home\.invalid serves the same commit/);
  for (const [result, reason] of [
    [verify('delayed', '--build-minutes=20'), /No finished Cloudflare Pages check run .* after 20 minutes/],
    [verify('timeout'), /No finished Cloudflare Pages check run .* after 30 minutes/],
    [verify('stale'), /These hosts do not serve .* after 5 minutes:\n- home\.invalid serves/],
    [verify('moved'), /After verifying the web hosts, production points at/],
  ]) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stdout, /- Web:/);
  }
});

test('the web job allows the full Pages wait, sequential live checks and state reporting', () => {
  const web = jobText(read(repo, '.github/workflows/deploy-production.yml'), 'web');
  const minutes = Number(web.match(/^ {4}timeout-minutes: (\d+)/m)?.[1]);
  // The deployment URL, primary domain and two default aliases each get a separate five-minute window.
  assert.ok(minutes >= 30 + 4 * 5 + 5, 'web job may time out before verification and state reporting finish');
});

// The `on:` block of a workflow file.
const triggers = rel => /^on:\n((?:[ \t]+.*\n|\n)*)/m.exec(read(repo, rel))[1];

test('pushes to main no longer deploy production; only the gated Deploy production workflow does', () => {
  const phala = triggers('.github/workflows/deploy-backend-phala.yml');
  assert.doesNotMatch(phala, /^\s+(push|workflow_dispatch):/m);
  assert.match(phala, /^ {2}workflow_call:/m);
  const phalaText = read(repo, '.github/workflows/deploy-backend-phala.yml');
  // It deploys the gated commit it is given, never the caller's (main's) SHA.
  assert.match(phala, /^ {2}workflow_call:\n {4}inputs:\n {6}ref:/m);
  assert.doesNotMatch(phalaText, /github\.sha|GITHUB_SHA/);
  assert.match(phalaText, /ref: \$\{\{ inputs\.ref \}\}/);
  assert.match(phalaText, /BUILD_REVISION=\$\{\{ inputs\.ref \}\}/);
  assert.match(phalaText, /if \[ "\$revision" = "\$DEPLOY_SHA" \] && \[ "\$version" = "\$expected_version" \]/);
  assert.match(phalaText, /state=changed-unverified/);

  const production = read(repo, '.github/workflows/deploy-production.yml');
  assert.doesNotMatch(triggers('.github/workflows/deploy-production.yml'), /^\s+(push|pull_request):/m);
  assert.match(production, /uses: \.\/\.github\/workflows\/deploy-backend-phala\.yml/);
  assert.match(production, /needs: \[target, backend\]/);
  // Web needs the backend to be skipped, or to prove it serves this commit and version.
  assert.match(production, /needs\.backend\.result == 'skipped' \|\|\s+\(needs\.backend\.result == 'success' && needs\.backend\.outputs\.revision == needs\.target\.outputs\.sha &&\s+needs\.backend\.outputs\.version == needs\.target\.outputs\.backend-version\)/);
  assert.match(production, /node scripts\/release\/deploy-target\.mjs --commit "\$commit"/);
  // Runs from main only; the backend gets the gated SHA.
  assert.match(production, /EXPECTED: \$\{\{ github\.repository \}\}\/\.github\/workflows\/deploy-production\.yml@refs\/heads\/main/);
  assert.match(production, /if \[ "\$GITHUB_REF" != refs\/heads\/main \] \|\| \[ "\$WORKFLOW_REF" != "\$EXPECTED" \]; then/);
  assert.match(production, /uses: \.\/\.github\/workflows\/deploy-backend-phala\.yml\n\s+with:\n\s+ref: \$\{\{ needs\.target\.outputs\.sha \}\}/);

  const release = read(repo, '.github/workflows/release.yml');
  assert.ok(release.indexOf('node scripts/release/dispatch.mjs') > release.indexOf('push --atomic origin HEAD:refs/heads/main'),
    'the Release job dispatches only after the tags are pushed');
});

// One web build: the Pages project behind tinycloud.chat also serves home.tinycloud.xyz, so there is no second job or build flag.
test('production deploys one web build, with no Home variant job', () => {
  const production = read(repo, '.github/workflows/deploy-production.yml');
  assert.doesNotMatch(production, /^ {2}web-home:/m);
  assert.doesNotMatch(production, /VITE_HOME_SITE|TINYCHAT_HOME_PAGES_PROJECT/);
  const report = /^ {2}report:\n([\s\S]*?)(?=^ {2}\S|(?![\s\S]))/m.exec(production)?.[1];
  assert.match(report, /^ {4}needs: \[target, backend, web\]$/m);
  assert.match(report, /^ {4}if: always\(\)$/m);
});

// Manual deploys: a stable release tag per selected unit on a main commit, or an explicitly confirmed hotfix.
function deployRepo(t) {
  const root = tagRepo(t);
  editJson(root, 'backend/package.json', pkg => { pkg.version = '0.1.1'; });
  editJson(root, 'frontend/package.json', pkg => { pkg.version = '0.2.0'; });
  const stable = commitAll(root, 'chore(release): stable versions [skip ci]');
  git(root, 'tag', '-a', '@tinychat/backend@0.1.1', '-m', 'backend', stable);
  git(root, 'tag', '-a', '@tinychat/frontend@0.2.0', '-m', 'frontend', stable);
  return { root, stable };
}
const target = (root, ...args) => run('deploy-target.mjs', ['--root', root, '--main', 'main', ...args]);

test('deploy-target.mjs accepts a stable release tag on main for each selected unit', t => {
  const { root } = deployRepo(t);
  const both = target(root, '--backend', 'true', '--web', 'true');
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /^label=@tinychat\/backend@0\.1\.1 @tinychat\/frontend@0\.2\.0$/m);
  assert.match(both.stdout, /^released=true$/m);
  assert.match(both.stdout, /^backend-version=0\.1\.1$/m);
  assert.equal(target(root, '--backend', 'false', '--web', 'false').status, 1);
});

test('deploy-target.mjs refuses unreleased commits unless allow_unreleased and the full SHA are given', t => {
  const { root } = deployRepo(t);
  write(root, 'backend/src/fix.ts', 'export {};\n');
  const fix = commitAll(root, 'fix: hotfix on main');
  const refused = target(root, '--backend', 'true', '--web', 'false');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /@tinychat\/backend@0\.1\.1 does not tag/);
  assert.match(refused.stderr, new RegExp(`confirm_sha=${fix}`));

  assert.equal(target(root, '--backend', 'true', '--web', 'false', '--allow-unreleased', 'true').status, 1, 'no SHA');
  assert.equal(target(root, '--backend', 'true', '--web', 'false', '--allow-unreleased', 'true', '--confirm-sha', fix.slice(0, 12)).status, 1, 'short SHA');
  assert.equal(target(root, '--backend', 'true', '--web', 'false', '--allow-unreleased', 'false', '--confirm-sha', fix).status, 1, 'not allowed');
  const hotfix = target(root, '--backend', 'true', '--web', 'false', '--allow-unreleased', 'true', '--confirm-sha', fix);
  assert.equal(hotfix.status, 0, hotfix.stderr);
  assert.match(hotfix.stdout, /^released=false$/m);
  assert.match(hotfix.stdout, /^label=unreleased hotfix [0-9a-f]{12}$/m);

  // Beta versions and commits off main are unreleased too.
  const beta = deployRepo(t).root;
  editJson(beta, 'backend/package.json', pkg => { pkg.version = '0.1.2-beta.0'; });
  commitAll(beta, 'beta');
  assert.match(target(beta, '--backend', 'true', '--web', 'false').stderr, /0\.1\.2-beta\.0, not a stable version/);
  const side = deployRepo(t).root;
  git(side, 'checkout', '-q', '-b', 'side');
  write(side, 'x.txt', 'x\n');
  const off = commitAll(side, 'off main');
  git(side, 'tag', '-f', '-a', '@tinychat/backend@0.1.1', '-m', 'moved', off);
  assert.match(target(side, '--backend', 'true', '--web', 'false').stderr, /is not on main/);
});

// Desktop releases: one build per new exo-desktop tag, numeric Apple bundle versions, release plan and notes.
test('planDispatches builds a desktop release from main for each new stable exo-desktop tag, never for betas or baselines', () => {
  const desktop = (channel, tags) => planDispatches({ channel, tags }).filter(({ workflow }) => workflow === 'desktop-release.yml').map(({ ref, inputs }) => `${ref} ${inputs.tag}`);
  // Beta desktop releases are manual (gh workflow run desktop-release.yml --ref main -f tag=...).
  assert.deepEqual(planDispatches({ channel: 'beta', tags: ['exo-desktop@0.2.0-beta.3', '@tinychat/frontend@0.2.0-beta.3'] }), []);
  assert.deepEqual(desktop('stable', ['exo-desktop@0.2.0', '@tinychat/frontend@0.2.0', '@tinychat/backend@0.1.1']), ['main exo-desktop@0.2.0']);
  assert.deepEqual(desktop('beta', ['@tinychat/backend@0.1.2-beta.0']), []);
  assert.deepEqual(desktop('none', ['exo-desktop@0.1.0', '@tinychat/frontend@0.1.0', '@tinychat/backend@0.1.0']), []);
});

test('desktopBundleVersions: numeric X.Y.Z short version and a build number that grows with every release', () => {
  assert.deepEqual(desktopBundleVersions('0.2.0-beta.3'), { shortVersion: '0.2.0', bundleVersion: '200003', prerelease: true });
  assert.deepEqual(desktopBundleVersions('0.2.0'), { shortVersion: '0.2.0', bundleVersion: '200999', prerelease: false });
  assert.deepEqual(desktopBundleVersions('1.12.4-beta.0'), { shortVersion: '1.12.4', bundleVersion: '11204000', prerelease: true });
  const order = ['0.1.0', '0.2.0-beta.0', '0.2.0-beta.1', '0.2.0-beta.12', '0.2.0', '0.2.1-beta.0', '0.2.1', '0.10.0', '1.0.0-beta.0', '1.0.0', '213.99.99'];
  const builds = order.map(version => Number(desktopBundleVersions(version).bundleVersion));
  assert.deepEqual([...builds].sort((a, b) => a - b), builds);
  assert.ok(builds.at(-1) < 2 ** 31);
  for (const version of order) assert.match(desktopBundleVersions(version).shortVersion, /^\d+\.\d+\.\d+$/);
  assert.throws(() => desktopBundleVersions('0.100.0'), /does not fit/);
  assert.throws(() => desktopBundleVersions('0.2.0-beta.999'), /does not fit/);
  assert.throws(() => desktopBundleVersions('0.2.0-rc.1'), /must be X\.Y\.Z or X\.Y\.Z-beta\.N/);
});

test('changelogSection returns one version\'s entries and treats "No changes" as empty', () => {
  const text = '# exo-desktop\n\n## 0.2.0-beta.1\n\n### Patch Changes\n\n- a328407: Desktop fix Y\n\n## 0.2.0-beta.0\n\nNo changes in this release.\n';
  assert.equal(changelogSection(text, '0.2.0-beta.1'), '### Patch Changes\n\n- a328407: Desktop fix Y');
  assert.equal(changelogSection(text, '0.2.0-beta.0'), '');
  assert.equal(changelogSection(text, '0.2.0'), '');
});

test('desktop-bundle-config.mjs writes the Info.plist overlay for tauri build --config', t => {
  const root = manifests(t);
  for (const dir of ['desktop', 'frontend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = '0.3.0-beta.4'; });
  const out = join(tempDir(t), 'bundle');
  const result = run('desktop-bundle-config.mjs', ['--root', root, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^version=0\.3\.0-beta\.4$/m);
  // The name and identifier come from the built tree's tauri.conf.json.
  assert.match(result.stdout, new RegExp(`^product-name=${JSON.parse(read(root, 'desktop/src-tauri/tauri.conf.json')).productName}$`, 'm'));
  assert.match(result.stdout, /^bundle-identifier=xyz\.tinycloud\.exo$/m);
  assert.match(result.stdout, /^short-version=0\.3\.0$/m);
  assert.match(result.stdout, /^bundle-version=300004$/m);
  assert.match(result.stdout, /^prerelease=true$/m);
  const schema = JSON.parse(readFileSync(join(repo, 'desktop/node_modules/@tauri-apps/cli/config.schema.json'), 'utf8'));
  const base = JSON.parse(read(repo, 'desktop/src-tauri/tauri.conf.json'));
  const validate = new eslintAjv({ allErrors: true, unknownFormats: 'ignore', logger: false }).compile(schema);
  const merged = overlay => ({
    ...base,
    ...overlay,
    bundle: { ...base.bundle, ...overlay.bundle, macOS: { ...base.bundle.macOS, ...overlay.bundle.macOS } },
  });
  const validateConfig = config => {
    assert.ok(validate(config), JSON.stringify(validate.errors, null, 2));
  };

  const normal = JSON.parse(read(out, 'tauri.bundle.conf.json'));
  assert.deepEqual(Object.keys(normal), ['bundle']);
  assert.equal(normal.bundle.macOS.infoPlist, join(out, 'Info.bundle-version.plist'));
  assert.equal(normal.bundle.macOS.signingIdentity, undefined);
  const normalEffective = merged(normal);
  assert.equal(normalEffective.identifier, 'xyz.tinycloud.exo');
  assert.equal(normalEffective.productName, base.productName);
  validateConfig(normalEffective);
  const smokeResult = run('desktop-bundle-config.mjs', ['--root', root, '--out', out, '--smoke']);
  assert.equal(smokeResult.status, 0, smokeResult.stderr);
  const smoke = JSON.parse(read(out, 'tauri.bundle.conf.json'));
  assert.equal(smoke.identifier, 'xyz.tinycloud.exo.smoke');
  assert.equal(smoke.productName, `${base.productName} Smoke`);
  assert.equal(smoke.bundle.identifier, undefined);
  assert.equal(smoke.bundle.productName, undefined);
  const smokeEffective = merged(smoke);
  assert.equal(smokeEffective.identifier, 'xyz.tinycloud.exo.smoke');
  assert.equal(smokeEffective.productName, `${base.productName} Smoke`);
  validateConfig(smokeEffective);
  // Unsigned builds: tauri bundle ad-hoc signs (identity "-"), sealing the app's resources before the DMG is built.
  const adHoc = run('desktop-bundle-config.mjs', ['--root', root, '--out', out, '--ad-hoc-sign']);
  assert.equal(adHoc.status, 0, adHoc.stderr);
  assert.deepEqual(JSON.parse(read(out, 'tauri.bundle.conf.json')).bundle.macOS, { infoPlist: join(out, 'Info.bundle-version.plist'), signingIdentity: '-' });
  const plist = read(out, 'Info.bundle-version.plist');
  assert.match(plist, /<key>CFBundleShortVersionString<\/key>\n\t<string>0\.3\.0<\/string>/);
  assert.match(plist, /<key>CFBundleVersion<\/key>\n\t<string>300004<\/string>/);
});

test('desktop-bundle-config emits a usable config path for normal and smoke builds', t => {
  const root = manifests(t);
  for (const dir of ['desktop', 'frontend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = '0.3.0-beta.4'; });
  const base = JSON.parse(read(repo, 'desktop/src-tauri/tauri.conf.json'));
  const expectedOutputs = ['version', 'short-version', 'bundle-version', 'prerelease', 'product-name', 'bundle-identifier', 'updater-pubkey', 'config'];

  for (const { smoke, identifier, productName } of [
    { smoke: false, identifier: 'xyz.tinycloud.exo', productName: base.productName },
    { smoke: true, identifier: 'xyz.tinycloud.exo.smoke', productName: `${base.productName} Smoke` },
  ]) {
    const temp = tempDir(t);
    const out = join(temp, 'bundle');
    const githubOutput = join(temp, 'github-output');
    const args = ['--root', root, '--out', out, ...(smoke ? ['--smoke'] : [])];
    const result = run('desktop-bundle-config.mjs', args, { GITHUB_OUTPUT: githubOutput });
    assert.equal(result.status, 0, result.stderr);

    const lines = readFileSync(githubOutput, 'utf8').trimEnd().split('\n');
    const outputs = Object.fromEntries(lines.map(line => {
      const separator = line.indexOf('=');
      assert.ok(separator > 0, `malformed workflow output: ${line}`);
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    assert.deepEqual(Object.keys(outputs).sort(), [...expectedOutputs].sort());
    for (const value of Object.values(outputs)) {
      assert.equal(typeof value, 'string');
      assert.ok(!value.includes('[object Object]'), 'outputs must not stringify an object');
    }

    assert.ok(isAbsolute(outputs.config));
    assert.ok(outputs.config.endsWith('tauri.bundle.conf.json'));
    assert.equal(outputs.config, join(out, 'tauri.bundle.conf.json'));
    assert.ok(existsSync(outputs.config));
    const overlay = JSON.parse(readFileSync(outputs.config, 'utf8'));
    const effective = {
      ...base,
      ...overlay,
      bundle: { ...base.bundle, ...overlay.bundle, macOS: { ...base.bundle.macOS, ...overlay.bundle.macOS } },
    };
    assert.equal(effective.identifier, identifier);
    assert.equal(effective.productName, productName);
    assert.equal(outputs['product-name'], productName);
    assert.equal(outputs['bundle-identifier'], identifier);
  }
});

// The product name becomes file, volume and asset names, so only words of letters and digits pass.
test('desktop-bundle-config.mjs refuses a productName or identifier that is unsafe in paths', t => {
  for (const [key, value] of [['productName', '../Exo'], ['productName', 'Tiny/Cloud'], ['productName', 'Exo '], ['productName', ''], ['productName', 'TinyCloud "Home"'], ['identifier', 'xyz.tinycloud/exo'], ['identifier', 'exo']]) {
    const root = manifests(t);
    editJson(root, 'desktop/src-tauri/tauri.conf.json', conf => { conf[key] = value; });
    const result = run('desktop-bundle-config.mjs', ['--root', root, '--out', join(tempDir(t), 'bundle')]);
    assert.equal(result.status, 1, `${key}=${value}`);
    assert.match(result.stderr, new RegExp(`tauri\\.conf\\.json ${key} must be`));
  }
  const spaced = manifests(t);
  editJson(spaced, 'desktop/src-tauri/tauri.conf.json', conf => { conf.productName = 'TinyCloud One'; });
  const ok = run('desktop-bundle-config.mjs', ['--root', spaced, '--out', join(tempDir(t), 'bundle'), '--smoke']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^product-name=TinyCloud One Smoke$/m);
});

// A repo whose main has a release commit at `version`, tagged `exo-desktop@<version>`.
function releasePlanRepo(t, version, productName = 'TinyCloud One') {
  const root = manifests(t);
  for (const dir of ['desktop', 'frontend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = version; });
  editJson(root, 'desktop/src-tauri/tauri.conf.json', conf => { conf.productName = productName; });
  write(root, 'desktop/CHANGELOG.md', `# exo-desktop\n\n## ${version}\n\n### Patch Changes\n\n- abc1234: Desktop fix Y\n\n## 0.1.0\n\n- Old\n`);
  write(root, 'frontend/CHANGELOG.md', `# @tinychat/frontend\n\n## ${version}\n\n### Minor Changes\n\n- def5678: Web feature X\n`);
  initRepo(root);
  const sha = commitAll(root, 'chore(release): versions [skip ci]');
  git(root, 'tag', '-a', `exo-desktop@${version}`, '-m', version, sha);
  return { root, sha };
}
// signing is the EXO_DESKTOP_SIGNING value passed as --signing; null leaves the flag out.
function releasePlan(t, root, tag, signing = 'required') {
  const notes = join(tempDir(t), 'notes.md');
  const args = ['--root', root, '--tag', tag, '--notes', notes, '--main', 'main', ...(signing === null ? [] : ['--signing', signing])];
  return { result: run('desktop-release-plan.mjs', args), notes };
}

test('desktop-release-plan.mjs: a beta tag on main becomes a pre-release built from that commit', t => {
  const { root, sha } = releasePlanRepo(t, '0.2.0-beta.3');
  // Later main work must not leak into the release: data comes from the tag's commit, not the checkout.
  editJson(root, 'desktop/package.json', pkg => { pkg.version = '0.2.0-beta.4'; });
  editJson(root, 'desktop/src-tauri/tauri.conf.json', conf => { conf.productName = 'Renamed Later'; });
  write(root, 'desktop/CHANGELOG.md', '# exo-desktop\n\n## 0.2.0-beta.3\n\n- Rewritten later\n');
  commitAll(root, 'later');
  const { result, notes } = releasePlan(t, root, 'exo-desktop@0.2.0-beta.3');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^tag=exo-desktop@0\.2\.0-beta\.3$/m);
  assert.match(result.stdout, new RegExp(`^sha=${sha}$`, 'm'));
  assert.match(result.stdout, /^channel=beta$/m);
  assert.match(result.stdout, /^prerelease=true$/m);
  assert.match(result.stdout, /^title=TinyCloud One 0\.2\.0-beta\.3 \(beta\)$/m);
  assert.match(result.stdout, /^asset-prefix=TinyCloud-One_0\.2\.0-beta\.3_aarch64$/m);
  assert.match(result.stdout, /^signing=required$/m);
  const text = readFileSync(notes, 'utf8');
  assert.match(text, /\*\*Beta\.\*\* A pre-release of TinyCloud One 0\.2\.0/);
  assert.match(text, /^- TinyCloud One 0\.2\.0-beta\.3 for Apple Silicon Macs/m);
  assert.match(text, /## Desktop\n\n### Patch Changes\n\n- abc1234: Desktop fix Y\n/);
  assert.match(text, /## Web app \(bundled, @tinychat\/frontend@0\.2\.0-beta\.3\)\n\n### Minor Changes\n\n- def5678: Web feature X\n/);
  assert.match(text, /CFBundleShortVersionString 0\.2\.0, CFBundleVersion 200003/);
  assert.match(text, new RegExp(`built from \`${sha}\``));
  assert.match(text, /Developer ID signed, notarized and stapled/);
  assert.doesNotMatch(text, /UNSIGNED/);
  assert.doesNotMatch(text, /- Old|Rewritten later|Renamed Later/);
});

test('desktop-release-plan.mjs names a release before the rename after its own productName', t => {
  const { root } = releasePlanRepo(t, '0.2.0-beta.3', 'Exo');
  const { result } = releasePlan(t, root, 'exo-desktop@0.2.0-beta.3');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^title=Exo 0\.2\.0-beta\.3 \(beta\)$/m);
  assert.match(result.stdout, /^asset-prefix=Exo_0\.2\.0-beta\.3_aarch64$/m);
  const unsafe = releasePlanRepo(t, '0.2.0-beta.3', 'Tiny/../Cloud');
  const refused = releasePlan(t, unsafe.root, 'exo-desktop@0.2.0-beta.3').result;
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /productName must be words of letters and digits/);
  assert.doesNotMatch(refused.stdout, /^(title|asset-prefix)=/m);
});

test('desktop-release-plan.mjs: a stable tag becomes the latest release', t => {
  const { root } = releasePlanRepo(t, '0.2.0');
  const { result, notes } = releasePlan(t, root, 'exo-desktop@0.2.0');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^channel=stable$/m);
  assert.match(result.stdout, /^prerelease=false$/m);
  assert.match(result.stdout, /^title=TinyCloud One 0\.2\.0$/m);
  assert.doesNotMatch(readFileSync(notes, 'utf8'), /Beta/);
});

const UNSIGNED_NOTICE = '> **UNSIGNED build — macOS will block it on first open. Open it once, then go to System Settings → Privacy & Security and click Open Anyway (macOS 15+). Or run: `xattr -dr com.apple.quarantine "/Applications/TinyCloud One.app"`.**';

test('desktop-release-plan.mjs --signing unsigned: a beta stays a pre-release, marked UNSIGNED in title and notes', t => {
  const { root, sha } = releasePlanRepo(t, '0.2.0-beta.3');
  const { result, notes } = releasePlan(t, root, 'exo-desktop@0.2.0-beta.3', 'unsigned');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^sha=${sha}$`, 'm'));
  assert.match(result.stdout, /^signing=unsigned$/m);
  assert.match(result.stdout, /^channel=beta$/m);
  assert.match(result.stdout, /^prerelease=true$/m);
  assert.match(result.stdout, /^title=TinyCloud One 0\.2\.0-beta\.3 \(beta, UNSIGNED\)$/m);
  assert.match(result.stdout, /^asset-prefix=TinyCloud-One_0\.2\.0-beta\.3_aarch64$/m);
  const text = readFileSync(notes, 'utf8');
  assert.ok(text.startsWith(`${UNSIGNED_NOTICE}\n\n> **Beta.**`), text);
  assert.match(text, /^- UNSIGNED: not Developer ID signed or notarized\. Check downloads against SHA256SUMS\.txt\.$/m);
  assert.doesNotMatch(text, /Developer ID signed, notarized and stapled/);
  assert.match(text, /## Desktop\n\n### Patch Changes\n\n- abc1234: Desktop fix Y\n/);
});

test('desktop-release-plan.mjs --signing unsigned: a stable is still the latest release, marked UNSIGNED', t => {
  const { root } = releasePlanRepo(t, '0.2.0');
  const { result, notes } = releasePlan(t, root, 'exo-desktop@0.2.0', 'unsigned');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^signing=unsigned$/m);
  assert.match(result.stdout, /^channel=stable$/m);
  assert.match(result.stdout, /^prerelease=false$/m);
  assert.match(result.stdout, /^title=TinyCloud One 0\.2\.0 \(UNSIGNED\)$/m);
  const text = readFileSync(notes, 'utf8');
  assert.ok(text.startsWith(`${UNSIGNED_NOTICE}\n\n## `), text);
  assert.doesNotMatch(text, /Beta|Developer ID signed, notarized and stapled/);
});

test('desktop-release-plan.mjs refuses a missing or unknown EXO_DESKTOP_SIGNING instead of guessing', t => {
  const { root } = releasePlanRepo(t, '0.2.0-beta.3');
  for (const signing of [null, '', 'Required', 'signed', 'optional', 'true']) {
    const { result, notes } = releasePlan(t, root, 'exo-desktop@0.2.0-beta.3', signing);
    assert.equal(result.status, 1, `--signing ${signing}`);
    assert.match(result.stderr, /EXO_DESKTOP_SIGNING must be "required" \(Developer ID sign \+ notarize\) or "unsigned" \(publish marked UNSIGNED\), got /);
    assert.match(result.stderr, /gh variable set EXO_DESKTOP_SIGNING --body <required\|unsigned>/);
    assert.doesNotMatch(result.stdout, /^(title|signing)=/m);
    assert.equal(existsSync(notes), false);
  }
});

test('desktop-release-plan.mjs refuses bad tags, tags off main and version mismatches', t => {
  const { root, sha } = releasePlanRepo(t, '0.2.0-beta.3');
  assert.match(releasePlan(t, root, 'refs/heads/main').result.stderr, /need an exo-desktop@<X\.Y\.Z or X\.Y\.Z-beta\.N> tag/);
  assert.match(releasePlan(t, root, '@tinychat/frontend@0.2.0-beta.3').result.stderr, /need an exo-desktop@/);
  assert.match(releasePlan(t, root, 'exo-desktop@0.2.0-beta.9').result.stderr, /Tag exo-desktop@0\.2\.0-beta\.9 does not exist/);

  git(root, 'tag', '-a', 'exo-desktop@0.2.0-beta.2', '-m', 'wrong version', sha);
  assert.match(releasePlan(t, root, 'exo-desktop@0.2.0-beta.2').result.stderr, /does not match desktop\/package\.json version 0\.2\.0-beta\.3/);

  git(root, 'checkout', '-q', '-b', 'side');
  editJson(root, 'desktop/package.json', pkg => { pkg.version = '0.2.0-beta.5'; });
  editJson(root, 'frontend/package.json', pkg => { pkg.version = '0.2.0-beta.5'; });
  const off = commitAll(root, 'not on main');
  git(root, 'tag', '-a', 'exo-desktop@0.2.0-beta.5', '-m', 'off main', off);
  const offMain = releasePlan(t, root, 'exo-desktop@0.2.0-beta.5').result;
  assert.equal(offMain.status, 1);
  assert.match(offMain.stderr, /is not on main: only release tags on main are built/);
});

test('desktop-release-plan.mjs refuses a beta older than the latest stable exo-desktop tag on main', t => {
  const { root, sha } = releasePlanRepo(t, '0.2.0-beta.3');
  const plan = tag => releasePlan(t, root, tag);
  // A lower stable on main, and a higher stable tag that is not on main (never published), don't block the beta.
  git(root, 'tag', '-a', 'exo-desktop@0.1.0', '-m', '0.1.0', sha);
  git(root, 'checkout', '-q', '-b', 'side');
  write(root, 'side.txt', 'off main\n');
  git(root, 'tag', '-a', 'exo-desktop@0.9.0', '-m', 'off main', commitAll(root, 'not on main'));
  git(root, 'checkout', '-q', 'main');
  assert.equal(plan('exo-desktop@0.2.0-beta.3').result.status, 0);

  // Stable 0.2.0 lands on main: its betas are superseded and refused before anything is written.
  for (const dir of ['desktop', 'frontend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = '0.2.0'; });
  git(root, 'tag', '-a', 'exo-desktop@0.2.0', '-m', '0.2.0', commitAll(root, 'chore(release): stable versions [skip ci]'));
  const refused = plan('exo-desktop@0.2.0-beta.3');
  assert.equal(refused.result.status, 1);
  assert.match(refused.result.stderr, /exo-desktop@0\.2\.0-beta\.3 is older than the latest stable release exo-desktop@0\.2\.0 on main: betas superseded by a stable release are not published/);
  assert.doesNotMatch(refused.result.stdout, /^(sha|title)=/m);
  assert.equal(existsSync(refused.notes), false);
  // The stable itself and the next version's betas still publish.
  assert.equal(plan('exo-desktop@0.2.0').result.status, 0);
  for (const dir of ['desktop', 'frontend']) editJson(root, `${dir}/package.json`, pkg => { pkg.version = '0.2.1-beta.0'; });
  const next = commitAll(root, 'chore(release): beta versions [skip ci]');
  git(root, 'tag', '-a', 'exo-desktop@0.2.1-beta.0', '-m', '0.2.1-beta.0', next);
  assert.equal(plan('exo-desktop@0.2.1-beta.0').result.status, 0);

  // Versions compare numerically, not as strings: 0.10.0 is newer than 0.2.1-beta.0.
  git(root, 'tag', '-a', 'exo-desktop@0.10.0', '-m', '0.10.0', next);
  assert.match(plan('exo-desktop@0.2.1-beta.0').result.stderr, /is older than the latest stable release exo-desktop@0\.10\.0 on main/);
});

test('the desktop build is defined once and shared by CI and releases', () => {
  for (const name of ['desktop.yml', 'desktop-release.yml', 'desktop-build.yml']) {
    const text = read(repo, `.github/workflows/${name}`);
    for (const command of ['tauri build', 'tauri bundle']) {
      const runs = (text.match(new RegExp(`^\\s+(?:run: )?bun run --cwd desktop ${command}`, 'gm')) ?? []).length;
      assert.equal(runs, name === 'desktop-build.yml' ? 1 : 0, `${name} runs ${command} ${runs} times`);
    }
  }
  assert.match(triggers('.github/workflows/desktop-build.yml'), /^ {2}workflow_call:/m);
  for (const name of ['desktop.yml', 'desktop-release.yml']) assert.match(read(repo, `.github/workflows/${name}`), /uses: \.\/\.github\/workflows\/desktop-build\.yml/);
  const build = read(repo, '.github/workflows/desktop-build.yml');
  assert.match(build, /shared-key: exo-desktop-macos-arm64/);
  assert.match(build, /tauri build --no-bundle --config "\$TAURI_BUNDLE_CONFIG"/);
  assert.match(build, /tauri bundle --config "\$TAURI_BUNDLE_CONFIG"/);
  // Only main's own CI builds write the cache; release and signing builds only restore it.
  assert.match(build, /SAVE_CACHE: \$\{\{ github\.ref == 'refs\/heads\/main' && inputs\.ref == '' && !inputs\.sign \}\}/);
  assert.match(build, /ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}/);
});

test('desktop releases run main\'s workflow on a validated tag and publish unsigned only when EXO_DESKTOP_SIGNING says so', () => {
  const release = read(repo, '.github/workflows/desktop-release.yml');
  assert.match(triggers('.github/workflows/desktop-release.yml'), /^ {2}workflow_dispatch:\n {4}inputs:\n {6}tag:/m);
  assert.match(release, /if \[ "\$GITHUB_REF" != refs\/heads\/main \] \|\| \[ "\$WORKFLOW_REF" != "\$EXPECTED" \]; then/);
  assert.match(release, /EXPECTED: \$\{\{ github\.repository \}\}\/\.github\/workflows\/desktop-release\.yml@refs\/heads\/main/);
  assert.match(release, /ref: \$\{\{ needs\.plan\.outputs\.sha \}\}/);
  // The variable is read once, by the plan (which validates it); every later job uses the plan's value.
  assert.equal((release.match(/vars\.EXO_DESKTOP_SIGNING/g) ?? []).length, 1);
  const plan = release.slice(release.indexOf('  plan:'), release.indexOf('  build:'));
  assert.match(plan, /SIGNING: \$\{\{ vars\.EXO_DESKTOP_SIGNING \}\}/);
  assert.match(plan, /node scripts\/release\/desktop-release-plan\.mjs --tag "\$TAG" --notes "\$RUNNER_TEMP\/release-notes\.md" --signing "\$SIGNING"/);
  assert.match(plan, /signing: \$\{\{ steps\.plan\.outputs\.signing \}\}/);
  const inspect = stepScript(plan, 'Require a signed beta plan for App ID inspection');
  assert.match(stepNamed(plan, 'Require a signed beta plan for App ID inspection'), /if: inputs\.inspect-app-id \|\| inputs\.inspect-mobile-id\n/);
  for (const [INSPECT, SIGNING, BETA, expected] of [
    ['true', 'required', 'true', 0], ['true', 'unsigned', 'true', 1],
    ['true', 'required', 'false', 1], ['false', 'required', 'true', 1],
  ]) {
    const result = spawnSync('bash', ['-euc', inspect], { env: { INSPECT, SIGNING, BETA }, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr);
  }
  const registration = stepScript(plan, 'Validate initial Mac App ID registration');
  const valid = { REQUESTED: 'xyz.tinycloud.exo', SIGNING: 'required', BETA: 'true', INSPECT: 'false' };
  for (const override of [{}, { REQUESTED: 'xyz.tinycloud.home' }, { SIGNING: 'unsigned' }, { BETA: 'false' }, { INSPECT: 'true' }]) {
    const result = spawnSync('bash', ['-euc', registration], { env: { ...valid, ...override }, encoding: 'utf8' });
    assert.equal(result.status, Object.keys(override).length ? 1 : 0, result.stderr);
  }
  assert.match(jobText(release, 'build'), /\n\s+inspect-app-id: \$\{\{ inputs\.inspect-app-id \}\}\n/);
  // Signing (and the desktop-release environment) only for an explicit `required`. Environment secrets reach a called
  // workflow only through `secrets: inherit` (ios-testflight.yml run 42702360795 found all of them missing without
  // it), so the build call passes them; desktop-build.yml gates every reference on inputs.sign and keeps them out of
  // the build job (the signing job-graph test). This workflow itself references none.
  assert.match(release, /uses: \.\/\.github\/workflows\/desktop-build\.yml\n(?:\s+#.*\n)*\s+secrets: inherit\n\s+with:\n(?:.*\n){2}\s+sign: \$\{\{ needs\.plan\.outputs\.signing == 'required' \}\}\n/);
  assert.equal((release.match(/secrets: inherit/g) ?? []).length, 1);
  assert.doesNotMatch(release, /secrets\./);
  const publish = release.slice(release.indexOf('  publish:'));
  assert.match(publish, /SIGNING: \$\{\{ needs\.plan\.outputs\.signing \}\}/);
  const signedCheck = publish.indexOf('case "$SIGNING:$SIGNED" in');
  assert.ok(signedCheck !== -1 && signedCheck < publish.indexOf('gh release create'), 'the signed check precedes any release write');
  assert.match(publish, /--title "\$TITLE"/);
});

// The `run:` script of the named workflow step (a `run: |` block dedented, or a one-line `run: <command>`).
function stepScript(text, name) {
  const start = text.indexOf(`- name: ${name}\n`);
  assert.notEqual(start, -1, `no step ${name}`);
  const lines = text.slice(start).split('\n');
  const stepIndent = lines[0].indexOf('- name:');
  const end = lines.findIndex((line, index) => index > 0 && line.trim() && line.search(/\S/) <= stepIndent);
  const step = end === -1 ? lines : lines.slice(0, end);
  const runLine = step.findIndex(line => /^\s+run: /.test(line));
  assert.notEqual(runLine, -1, `step ${name} has no run:`);
  const inline = /^\s+run: (.*)$/.exec(step[runLine])[1];
  if (inline !== '|') return inline;
  const indent = step[runLine].indexOf('run:') + 2;
  const body = [];
  for (const line of step.slice(runLine + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n').replace(/\n+$/, '');
}

test('the publish gate passes only a build that matches the plan\'s explicit signing mode', () => {
  const release = read(repo, '.github/workflows/desktop-release.yml');
  const script = stepScript(release, 'Require the planned build, signed unless the plan says unsigned');
  // GitHub runs `bash -e {0}` steps with these env vars (TAG from the job).
  const gate = (signing, signed, built = '0.2.0-beta.3') => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TAG: 'exo-desktop@0.2.0-beta.3', PLANNED: '0.2.0-beta.3', BUILT: built, SIGNING: signing, SIGNED: signed },
  });
  const unsigned = gate('unsigned', 'false');
  assert.equal(unsigned.status, 0, unsigned.stdout);
  assert.match(unsigned.stdout, /::warning::Publishing exo-desktop@0\.2\.0-beta\.3 UNSIGNED/);
  const signed = gate('required', 'true');
  assert.equal(signed.status, 0, signed.stdout);
  assert.doesNotMatch(signed.stdout, /UNSIGNED/);
  for (const [signing, signedOutput] of [['required', 'false'], ['required', ''], ['', 'false'], ['', 'true'], ['unsigned', 'true'], ['Unsigned', 'false']]) {
    const refused = gate(signing, signedOutput);
    assert.equal(refused.status, 1, `${signing}:${signedOutput}`);
    assert.match(refused.stdout, new RegExp(`::error::Refusing to publish exo-desktop@0\\.2\\.0-beta\\.3: EXO_DESKTOP_SIGNING=${signing} but the build reports signed=${signedOutput}\\.`));
  }
  const mismatch = gate('required', 'true', '0.2.0-beta.4');
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stdout, /::error::Planned 0\.2\.0-beta\.3 but built 0\.2\.0-beta\.4/);
});

// Tags are mutable: every non-local action runs from a full commit SHA, with the version it was resolved from noted.
test('every workflow pins its actions to a full commit SHA', () => {
  const unpinned = [];
  for (const name of readdirSync(join(repo, '.github/workflows')).filter(file => /\.ya?ml$/.test(file))) {
    read(repo, `.github/workflows/${name}`).split('\n').forEach((line, index) => {
      const use = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line);
      if (!use || use[1].startsWith('./')) return;
      if (!/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(use[1]) || !/^\s+#\s*\S/.test(use[2])) unpinned.push(`${name}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(unpinned, [], 'pin each action as owner/repo@<40-hex SHA> # vX.Y.Z');
});

// Release tags and the production branch are pushed only with the release-push deploy key (ruleset bypass).
test('release tags and production go over the release-push deploy key, from main-only environments', () => {
  const release = read(repo, '.github/workflows/release.yml');
  const production = read(repo, '.github/workflows/deploy-production.yml');
  assert.match(release, /environment: release-push/);
  assert.match(release, /scripts\/release\/deploy-key-push\.sh --atomic HEAD:refs\/heads\/main "\$\{refs\[@\]\}"/);
  assert.match(release, /RELEASE_PUSH_SSH_KEY: \$\{\{ secrets\.RELEASE_PUSH_SSH_KEY \}\}/);
  assert.doesNotMatch(release, /extraheader=\$auth" push --atomic/);
  const web = production.slice(production.indexOf('  web:'), production.indexOf('  report:'));
  assert.match(web, /environment: release-push/);
  assert.match(web, /run: scripts\/release\/deploy-key-push\.sh "\$COMMIT:refs\/heads\/production"/);
  assert.doesNotMatch(web, /contents: write|extraheader/);
  for (const text of [release, production]) assert.doesNotMatch(text, /push[^\n]*origin[^\n]*refs\/(tags|heads\/production)/);
});

test('deploy-key-push.sh refuses to run without the deploy key', () => {
  const result = spawnSync('bash', [join(repo, 'scripts/release/deploy-key-push.sh'), 'HEAD:refs/heads/production'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: 'TinyCloudLabs/tinychat', RELEASE_PUSH_SSH_KEY: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::RELEASE_PUSH_SSH_KEY is not set/);
});

test('deploy-target.mjs gates an older release commit from main\'s checkout (rollback)', t => {
  const { root, stable } = deployRepo(t);
  write(root, 'backend/src/next.ts', 'export {};\n');
  commitAll(root, 'later main work');
  const rollback = target(root, '--commit', 'refs/tags/@tinychat/backend@0.1.1', '--backend', 'true', '--web', 'false');
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.match(rollback.stdout, new RegExp(`^sha=${stable}$`, 'm'));
  assert.match(rollback.stdout, /^label=@tinychat\/backend@0\.1\.1$/m);
});

// Release tooling vs app source: a release builds the tag's commit, but every script the workflows run comes from the
// workflow commit (github.workflow_sha, main for releases). exo-desktop@0.2.0-beta.3 failed when main's desktop-build.yml
// passed --ad-hoc-sign to the tag's older desktop-bundle-config.mjs.
test('desktop builds and releases run release tooling from the workflow commit, never from the built tree', t => {
  const workflow = read(repo, '.github/workflows/desktop-build.yml');
  // The build job checks out the app at `ref` and the tooling separately; the preflight and sign jobs check out only
  // the tooling (see the signing job-graph test below).
  const build = jobText(workflow, 'build');
  const at = name => build.indexOf(`- name: ${name}\n`);
  const tooling = build.slice(at('Check out the release tooling'), build.indexOf('\n\n', at('Check out the release tooling')));
  assert.match(tooling, /\n\s+uses: actions\/checkout@[0-9a-f]{40} # v\S+\n\s+with:\n/);
  assert.match(tooling, /\n\s+ref: \$\{\{ github\.workflow_sha \}\}\n/);
  assert.match(tooling, /\n\s+path: \.release-tooling\n/);
  assert.match(tooling, /\n\s+persist-credentials: false$/);
  assert.doesNotMatch(tooling, /secrets\.|inputs\.|if:/);
  assert.ok(at('Check out the release tooling') !== -1 && at('Check out the release tooling') < at('Bundle versions'));
  // Every script under scripts/release that the build job runs (comments aside) is the tooling checkout's.
  const code = text => text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.deepEqual(code(build).match(/\S*scripts\/release\/\S+/g) ?? [], [
    '.release-tooling/scripts/release/desktop-bundle-config.mjs',
    '.release-tooling/scripts/release/desktop-profile.swift',
  ]);

  // Every desktop-release.yml checkout is the workflow commit: the plan's, and publish's tooling-only one for latest.json.
  const release = read(repo, '.github/workflows/desktop-release.yml');
  const plan = release.slice(release.indexOf('  plan:'), release.indexOf('  build:'));
  assert.equal((release.match(/uses: actions\/checkout@/g) ?? []).length, 2);
  assert.match(plan, /uses: actions\/checkout@[0-9a-f]{40} # v\S+\n\s+with:\n\s+ref: \$\{\{ github\.workflow_sha \}\}\n\s+fetch-depth: 0\n\s+persist-credentials: false\n/);
  assert.deepEqual(code(release).match(/\S*scripts\/release\/\S+/g), ['scripts/release/desktop-release-plan.mjs', 'scripts/release/desktop-updater.mjs']);
  assert.ok(release.indexOf('scripts/release/desktop-release-plan.mjs') < release.indexOf('  build:'));
  const publish = release.slice(release.indexOf('  publish:'));
  assert.match(publish, /- name: Check out the release tooling\n\s+uses: actions\/checkout@[0-9a-f]{40} # v\S+\n\s+with:\n\s+ref: \$\{\{ github\.workflow_sha \}\}\n\s+sparse-checkout: \|\n\s+\/scripts\/release\/\n\s+sparse-checkout-cone-mode: false\n\s+persist-credentials: false\n/);
  assert.doesNotMatch(withoutComments(publish), /secrets\.|environment:/);

  // Run the real "Bundle versions" step in a release tag's tree whose own (older) script would fail: it must use the
  // tooling checkout's script and read the version from the built tree.
  const workspace = manifests(t);
  for (const dir of ['desktop', 'frontend']) editJson(workspace, `${dir}/package.json`, pkg => { pkg.version = '0.2.0-beta.3'; });
  write(workspace, 'scripts/release/desktop-bundle-config.mjs', "throw new Error('the tag\\'s own release tooling ran');\n");
  symlinkSync(repo, join(workspace, '.release-tooling'));
  const temp = tempDir(t);
  const output = join(temp, 'github-output');
  writeFileSync(output, '');
  const bundleStep = stepScript(build, 'Bundle versions').replace(/\s+\$\{\{ inputs\.smoke && '--smoke' \|\| '' \}\}/, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', bundleStep], {
    cwd: workspace,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(output, 'utf8'), /^version=0\.2\.0-beta\.3$/m);
  assert.match(readFileSync(output, 'utf8'), /^bundle-version=200003$/m);
  assert.equal(JSON.parse(read(temp, 'exo-bundle/tauri.bundle.conf.json')).bundle.macOS.signingIdentity, '-');
});

test('verify-desktop-signing.sh rejects a missing app before running any check', t => {
  const result = spawnSync('bash', [join(repo, 'scripts/release/verify-desktop-signing.sh'), join(tempDir(t), 'TinyCloud One.app'), 'TinyCloud-One.dmg', 'ABCDE12345'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::no app bundle at/);
});

// iOS (Exo mobile) release scripts.
test('ios-bundle-versions.mjs: X.Y.Z from the product version, the build number as given', t => {
  const root = tempDir(t);
  write(root, 'frontend/package.json', `${JSON.stringify({ name: '@tinychat/frontend', version: '0.2.0-beta.2' })}\n`);
  const ok = run('ios-bundle-versions.mjs', ['--root', root, '--build-number', '42']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^version=0\.2\.0-beta\.2$/m);
  assert.match(ok.stdout, /^short-version=0\.2\.0$/m);
  assert.match(ok.stdout, /^build-number=42$/m);
  for (const bad of ['0', '-1', '1.2', 'abc', '']) {
    assert.match(run('ios-bundle-versions.mjs', ['--root', root, `--build-number=${bad}`]).stderr, /--build-number must be a positive integer/, bad);
  }
});

test('ios-signing.sh check names the missing ios-release secrets and fails', () => {
  const signing = (env, ...args) => spawnSync('bash', [join(repo, 'scripts/release/ios-signing.sh'), ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  const none = signing({}, 'check');
  assert.equal(none.status, 1);
  assert.match(none.stdout, /::error::TestFlight is not set up yet: the ios-release environment is missing APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_PRIVATE_KEY\. Nothing was built or uploaded\./);
  const good = { APPLE_TEAM_ID: 'ABCDE12345', APPLE_API_KEY: 'XYZ9876543', APPLE_API_ISSUER: '69a6de7e-1234-47e3-e053-5b8c7c11a4d1', APPLE_API_PRIVATE_KEY: 'x' };
  assert.equal(signing(good, 'check').status, 0);
  assert.match(signing({ ...good, APPLE_API_ISSUER: '' }, 'check').stdout, /is missing APPLE_API_ISSUER\./);
  assert.match(signing({ ...good, APPLE_TEAM_ID: 'abc' }, 'check').stdout, /APPLE_TEAM_ID must be the 10-character Team ID/);
});

test('ios-signing.sh write-key accepts the .p8 as is, on one line or base64, and refuses anything else', t => {
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('openssl not installed');
  const dir = tempDir(t);
  const pem = join(dir, 'source.p8');
  assert.equal(spawnSync('openssl', ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', pem]).status, 0);
  const text = read(dir, 'source.p8');
  const der = key => spawnSync('openssl', ['pkey', '-in', key, '-outform', 'DER']).stdout.toString('base64');
  const forms = { file: text, oneLine: text.replace(/\n/g, ''), spaces: text.replace(/\n/g, ' '), base64: Buffer.from(text).toString('base64') };
  for (const [form, value] of Object.entries(forms)) {
    const out = join(dir, form);
    const result = spawnSync('bash', [join(repo, 'scripts/release/ios-signing.sh'), 'write-key', out], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, APPLE_API_KEY: 'XYZ9876543', APPLE_API_PRIVATE_KEY: value },
    });
    assert.equal(result.status, 0, `${form}: ${result.stdout}${result.stderr}`);
    assert.equal(result.stdout.trim(), join(out, 'AuthKey_XYZ9876543.p8'));
    assert.equal(der(result.stdout.trim()), der(pem), form);
  }
  const bad = spawnSync('bash', [join(repo, 'scripts/release/ios-signing.sh'), 'write-key', join(dir, 'bad')], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, APPLE_API_KEY: 'XYZ9876543', APPLE_API_PRIVATE_KEY: 'not a key' },
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /::error::APPLE_API_PRIVATE_KEY is (not a readable \.p8 private key|neither the AuthKey_<id>\.p8 file nor base64 of it)/);
  assert.equal(existsSync(join(dir, 'bad', 'AuthKey_XYZ9876543.p8')), false, 'a bad key is not left on disk');
});

// Workflow structure helpers for the mobile release tests.
// One job of a workflow: from `  <id>:` under `jobs:` up to the next job.
function jobText(text, id) {
  const jobs = text.slice(text.indexOf('\njobs:\n'));
  const start = jobs.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `no job ${id}`);
  const rest = jobs.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[\w-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}
const jobIds = text => [...text.slice(text.indexOf('\njobs:\n')).matchAll(/\n {2}([\w-]+):\n/g)].map(match => match[1]);
// The steps of a job, one string each (steps sit at six spaces under `steps:`).
const jobSteps = job => job.slice(job.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1);
const stepNamed = (job, name) => {
  const found = jobSteps(job).find(step => step.includes(`- name: ${name}\n`));
  assert.ok(found, `no step ${name}`);
  return found;
};

function assertStepOutputsAreDeclared(job, generatedOutputs = {}) {
  const steps = jobSteps(job);
  const byId = new Map(steps.flatMap(step => {
    const id = step.match(/^\s+id: ([\w-]+)\s*$/m)?.[1];
    return id ? [[id, step]] : [];
  }));
  for (const [, id, output] of job.matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g)) {
    const step = byId.get(id);
    assert.ok(step, `workflow references missing step id '${id}'`);
    const declared = generatedOutputs[id] ?? new Set([
      ...[...step.matchAll(/echo\s+["']?([\w-]+)=/g)].map(match => match[1]),
    ]);
    if (/uses: actions\/cache\/restore@/.test(step)) {
      declared.add('cache-hit');
      declared.add('cache-primary-key');
    }
    assert.ok(declared.has(output), `step '${id}' does not produce output '${output}'`);
  }
}

function assertJobOutputsAreDeclared(build, consumer) {
  const outputSection = build.match(/\n    outputs:\n([\s\S]*?)\n    steps:/)?.[1];
  assert.ok(outputSection, 'build job declares reusable outputs');
  const declared = new Set([...outputSection.matchAll(/^ {6}([\w-]+):/gm)].map(match => match[1]));
  for (const [, output] of consumer.matchAll(/(?:needs|jobs)\.build\.outputs\.([\w-]+)/g)) {
    assert.ok(declared.has(output), `build job does not expose output '${output}'`);
  }
}
const withoutComments = text => text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
// Anything that would run project or third-party build code on the runner.
const PROJECT_CODE = /\bbunx?\b|setup-bun|setup-node|\bnpm\b|\bnpx\b|gradlew|\bcap (sync|copy|run)\b|xcodebuild (archive|build)|\bpod install\b|swift build|ios-bundle-versions/;

// iOS (Exo mobile): TestFlight runs only from main and refuses cleanly without its secrets. The archive job runs all
// build code with no environment and no secret; only the sign job, which checks out nothing but scripts/release at the
// workflow commit, is in ios-release, and it uploads exactly the .ipa it verified. CI runs both jobs unsigned.
test('TestFlight: secrets only in tooling-only jobs, the archive built with none, and exactly the verified .ipa uploaded', () => {
  const testflight = read(repo, '.github/workflows/ios-testflight.yml');
  assert.match(triggers('.github/workflows/ios-testflight.yml'), /^ {2}workflow_dispatch:\n {4}inputs:\n {6}mode:/m);
  assert.match(triggers('.github/workflows/ios-testflight.yml'), /\n {6}tag:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/);
  assert.doesNotMatch(triggers('.github/workflows/ios-testflight.yml'), /^\s+(push|pull_request|schedule|workflow_run):/m);
  assert.deepEqual(jobIds(testflight), ['plan', 'build', 'report']);
  const plan = jobText(testflight, 'plan');
  assert.match(plan, /environment: ios-release/);
  assert.match(plan, /runs-on: ubuntu-latest/);
  assert.match(plan, /EXPECTED: \$\{\{ github\.repository \}\}\/\.github\/workflows\/ios-testflight\.yml@refs\/heads\/main/);
  assert.match(plan, /if \[ "\$GITHUB_REF" != refs\/heads\/main \] \|\| \[ "\$WORKFLOW_REF" != "\$EXPECTED" \]; then/);
  assert.ok(plan.indexOf('Require the TestFlight workflow from main') < plan.indexOf('scripts/release/ios-signing.sh check'));
  assert.match(stepNamed(plan, 'Check out the release tooling'), /ref: \$\{\{ github\.workflow_sha \}\}\n\s+sparse-checkout: scripts\/release\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  // The target commit is resolved, with no secret, before the secrets are checked; build and sign use only it.
  const planOrder = ['Require the TestFlight workflow from main', 'Check out the release tooling', 'Resolve target commit', 'Check the ios-release secrets']
    .map(name => plan.indexOf(`- name: ${name}\n`));
  assert.ok(planOrder.every(index => index !== -1), `plan steps: ${planOrder}`);
  assert.deepEqual([...planOrder].sort((a, b) => a - b), planOrder);
  const resolveStep = stepNamed(plan, 'Resolve target commit');
  assert.match(resolveStep, /\n\s+id: target\n/);
  assert.match(resolveStep, /\n\s+TAG: \$\{\{ inputs\.tag \}\}\n/);
  assert.match(resolveStep, /run: scripts\/release\/mobile-release-target\.sh resolve -- "\$TAG"\n/);
  assert.doesNotMatch(resolveStep, /secrets\.|vars\./);
  assert.ok(plan.indexOf('${{ secrets.') > plan.indexOf('- name: Resolve target commit\n'), 'no secret is referenced before the target is resolved');
  for (const output of ['sha', 'version', 'short-version']) assert.match(plan, new RegExp(`\\n {6}${output}: \\$\\{\\{ steps\\.target\\.outputs\\.${output} \\}\\}\\n`));
  assert.deepEqual([...new Set(withoutComments(plan).match(/[\w./-]*scripts\/release\/[\w.-]+/g))], ['scripts/release/mobile-release-target.sh', 'scripts/release/ios-signing.sh']);
  assert.doesNotMatch(withoutComments(plan), PROJECT_CODE);
  assert.match(testflight, / {2}build:\n(?:.*\n)*?\s+needs: plan\n\s+uses: \.\/\.github\/workflows\/ios-build\.yml\n(?:\s+#.*\n)*\s+secrets: inherit\n\s+with:\n\s+ref: \$\{\{ needs\.plan\.outputs\.sha \}\}\n\s+tag: \$\{\{ inputs\.tag \}\}\n\s+build-number: \$\{\{ github\.run_number \}\}\n\s+sign: true\n\s+mode: \$\{\{ inputs\.mode \}\}\n/);
  // Environment secrets reach a called workflow only through `secrets: inherit`; only the build call passes them.
  assert.equal((testflight.match(/secrets: inherit/g) ?? []).length, 1);

  const build = read(repo, '.github/workflows/ios-build.yml');
  assert.match(triggers('.github/workflows/ios-build.yml'), /^ {2}workflow_call:/m);
  for (const input of ['ref', 'tag']) {
    assert.match(triggers('.github/workflows/ios-build.yml'), new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}type: string\\n {8}default: ""\\n`), input);
  }
  assert.deepEqual(jobIds(build), ['archive', 'sign']);
  assert.doesNotMatch(build, /continue-on-error|DEVELOPMENT_TEAM|secrets: inherit/);

  // The archive job: every build script, never an environment or a secret.
  const archive = jobText(build, 'archive');
  assert.doesNotMatch(withoutComments(archive), /environment:|secrets\.|vars\./);
  // The archive is of the target commit; an empty ref (CI) keeps the default checkout.
  assert.equal((archive.match(/uses: actions\/checkout@/g) ?? []).length, 1);
  assert.match(archive, /uses: actions\/checkout@[0-9a-f]{40} # v\S+\n\s+with:\n\s+ref: \$\{\{ inputs\.ref \}\}\n\s+persist-credentials: false\n/);
  const archiveOrder = ['Install JS deps', 'Build workspace packages and the production frontend', 'Sync Capacitor', 'Bundle versions',
    'Archive Exo for iOS', 'Check the archive', 'Package the archive', 'Hand the archive to the sign job'].map(name => archive.indexOf(`- name: ${name}\n`));
  assert.ok(archiveOrder.every(index => index !== -1), `archive steps: ${archiveOrder}`);
  assert.deepEqual([...archiveOrder].sort((a, b) => a - b), archiveOrder, 'the archive is checked before it is handed over');
  assert.match(stepNamed(archive, 'Archive Exo for iOS'), /CODE_SIGNING_ALLOWED=NO/);
  assert.match(stepNamed(archive, 'Sync Capacitor'), /env -u EXO_DEV_SERVER_URL/);
  assert.match(stepNamed(archive, 'Check the archive'), /server\.url/);
  assert.match(stepNamed(archive, 'Check the archive'), /PrivacyInfo\.xcprivacy/);
  assert.match(stepNamed(archive, 'Package the archive'), /ditto -c -k --sequesterRsrc --keepParent "\$ARCHIVE"/);
  assert.match(stepNamed(archive, 'Hand the archive to the sign job'), /name: exo-ios-xcarchive\n/);

  // The sign job: ios-release only when signing, its one checkout is the release tooling, no project code, no artifact.
  const sign = jobText(build, 'sign');
  assert.match(sign, /\n {4}needs: archive\n/);
  assert.match(sign, /environment: \$\{\{ inputs\.sign && 'ios-release' \|\| '' \}\}/);
  assert.equal((sign.match(/uses: actions\/checkout@/g) ?? []).length, 1);
  assert.match(stepNamed(sign, 'Check out the release tooling'), /ref: \$\{\{ github\.workflow_sha \}\}\n\s+sparse-checkout: scripts\/release\n\s+fetch-depth: \$\{\{ inputs\.sign && '0' \|\| '1' \}\}\n\s+persist-credentials: false/);
  assert.doesNotMatch(withoutComments(sign), PROJECT_CODE);
  assert.deepEqual([...new Set(withoutComments(sign).match(/[\w./-]*scripts\/release\/[\w.-]+/g))], ['scripts/release/mobile-release-target.sh', 'scripts/release/ios-signing.sh']);
  assert.doesNotMatch(sign, /upload-artifact|\btee\b/, 'neither the .ipa nor a signing log becomes a public artifact');
  const signOrder = ['Check out the release tooling', 'Verify signing provenance', 'Check signing secrets', 'Download the archive', 'Unpack the archive',
    'Write the App Store Connect API key', 'Create a temporary keychain', 'Export and sign for the App Store', 'Verify the App Store signature',
    'Validate with App Store Connect', 'Upload to TestFlight'].map(name => sign.indexOf(`- name: ${name}\n`));
  assert.ok(signOrder.every(index => index !== -1), `sign steps: ${signOrder}`);
  assert.deepEqual([...signOrder].sort((a, b) => a - b), signOrder, 'provenance, secrets, archive, then key, export, verification, upload');
  assert.ok(build.indexOf('${{ secrets.') > build.indexOf('- name: Verify signing provenance\n'), 'no secret is referenced before the provenance check');
  for (const step of jobSteps(sign).filter(text => text.includes('secrets.'))) {
    assert.match(step, /\n\s+if: inputs\.sign(?: && inputs\.mode == '(?:upload|validate)')?\n/, step.split('\n')[0]);
  }
  const provenance = stepNamed(sign, 'Verify signing provenance');
  assert.match(provenance, /\n\s+id: provenance\n\s+if: inputs\.sign\n/);
  assert.match(provenance, /EXPECTED: \$\{\{ github\.repository \}\}\/\.github\/workflows\/ios-testflight\.yml@refs\/heads\/main/);
  assert.match(provenance, /WORKFLOW_SHA: \$\{\{ github\.workflow_sha \}\}\n/);
  assert.match(provenance, /BUILD_REF: \$\{\{ inputs\.ref \|\| github\.sha \}\}\n/);
  assert.match(provenance, /TAG: \$\{\{ inputs\.tag \}\}\n/);
  assert.match(provenance, /if \[ "\$GITHUB_EVENT_NAME" != workflow_dispatch \] \|\| \[ "\$GITHUB_REF" != refs\/heads\/main \] \|\| \[ "\$WORKFLOW_REF" != "\$EXPECTED" \]; then/);
  assert.match(provenance, /case "\$MODE" in upload \| validate\) ;; \*\) fail /);
  assert.match(provenance, /\n\s+scripts\/release\/mobile-release-target\.sh verify -- "\$BUILD_REF" "\$TAG"\n/);
  // The archive job's versions are only strings: a signed build must report the verified commit's full version (so a
  // beta and a stable build sharing X.Y.Z are told apart) and its short version.
  const unpack = stepNamed(sign, 'Unpack the archive');
  assert.match(unpack, /VERSION: \$\{\{ needs\.archive\.outputs\.version \}\}\n/);
  assert.match(unpack, /EXPECTED_VERSION: \$\{\{ steps\.provenance\.outputs\.version \}\}\n/);
  assert.match(unpack, /TARGET_SHORT_VERSION: \$\{\{ steps\.provenance\.outputs\.short-version \}\}\n/);
  assert.match(unpack, /SIGN: \$\{\{ inputs\.sign \}\}\n/);
  const signCheck = unpack.match(/\n\s+if \[ "\$SIGN" = true \]; then\n([\s\S]*?)\n\s+fi\n/);
  assert.ok(signCheck, unpack);
  assert.match(signCheck[1], /\{ \[ -n "\$EXPECTED_VERSION" \] && \[ "\$VERSION" = "\$EXPECTED_VERSION" \]; \} \|\|\n\s+fail /);
  assert.match(signCheck[1], /\{ \[ -n "\$TARGET_SHORT_VERSION" \] && \[ "\$SHORT_VERSION" = "\$TARGET_SHORT_VERSION" \]; \} \|\|\n\s+fail /);
  assert.ok(unpack.indexOf('if [ "$SIGN" = true ]') < unpack.indexOf('ditto -x'), 'the versions are checked before the archive is unpacked');

  // One export (destination export, team from ExportOptions), and the upload sends that verified .ipa itself.
  assert.equal((withoutComments(build).match(/xcodebuild -exportArchive/g) ?? []).length, 1);
  assert.match(stepNamed(sign, 'Export and sign for the App Store'), /<key>destination<\/key><string>export<\/string>/);
  assert.match(stepNamed(sign, 'Export and sign for the App Store'), /<key>teamID<\/key><string>\$APPLE_TEAM_ID<\/string>/);
  assert.match(stepNamed(sign, 'Verify the App Store signature'), /scripts\/release\/ios-signing\.sh verify-ipa "\$ipa"/);
  const upload = stepNamed(sign, 'Upload to TestFlight');
  assert.match(upload, /if: inputs\.sign && inputs\.mode == 'upload'/);
  assert.match(upload, /IPA: \$\{\{ steps\.verify\.outputs\.ipa \}\}/);
  assert.match(upload, /IPA_SHA256: \$\{\{ steps\.verify\.outputs\.sha256 \}\}/);
  const altool = upload.indexOf('xcrun altool --upload-app -f "$IPA" -t ios --apiKey "$APPLE_API_KEY" --apiIssuer "$APPLE_API_ISSUER"');
  assert.ok(altool !== -1, 'altool uploads $IPA');
  assert.ok(upload.indexOf('if [ "$SIGNED" != true ]; then') < altool, 'the signed check precedes the upload');
  assert.ok(upload.indexOf('!= "$IPA_SHA256"') < altool, 'the digest check precedes the upload');
  assert.match(stepNamed(sign, 'Validate with App Store Connect'), /xcrun altool --validate-app -f "\$IPA"/);
  assert.match(sign, /signed: \$\{\{ steps\.verify\.outputs\.signed \|\| 'false' \}\}/);
  assert.match(build, /value: \$\{\{ jobs\.sign\.outputs\.signed \}\}/);

  const mobile = read(repo, '.github/workflows/mobile.yml');
  assert.match(mobile, /uses: \.\/\.github\/workflows\/ios-build\.yml/);
  assert.doesNotMatch(mobile, /sign:/, 'CI builds stay unsigned');
});

test('ios-signing.sh verify-ipa refuses development, ad hoc and in-house (ProvisionsAllDevices) profiles', () => {
  const script = read(repo, 'scripts/release/ios-signing.sh');
  const verify = script.slice(script.indexOf('verify_ipa() {'));
  assert.match(verify, /PlistBuddy -c 'Print :ProvisionedDevices' "\$profile" >\/dev\/null 2>&1; then\n\s+fail /);
  assert.match(verify, /PlistBuddy -c 'Print :ProvisionsAllDevices' "\$profile" >\/dev\/null 2>&1; then\n\s+fail /);
  assert.match(verify, /Entitlements:get-task-allow/);
});

test('iOS release checks the embedded WidgetKit extension and its own App Store profile', () => {
  const build = read(repo, '.github/workflows/ios-build.yml');
  const check = stepNamed(jobText(build, 'archive'), 'Check the archive');
  assert.match(check, /PlugIns\/ExoWidgets\.appex/);
  assert.match(check, /CFBundleIdentifier.*xyz\.tinycloud\.home\.widgets/);
  assert.match(check, /NSExtensionPointIdentifier.*com\.apple\.widgetkit-extension/);
  assert.match(check, /NSSupportsLiveActivities/);
  assert.match(check, /ExoWidgets privacy manifest/);

  const signing = read(repo, 'scripts/release/ios-signing.sh');
  const verify = signing.slice(signing.indexOf('verify_ipa() {'));
  assert.match(verify, /for signed in "\$app" "\$appex"; do/);
  assert.match(verify, /codesign --verify --strict --verbose=2 "\$signed"/);
  assert.match(verify, /security cms -D -i "\$signed\/embedded\.mobileprovision"/);
  assert.match(verify, /bundle="\$BUNDLE_ID\.widgets"/);
  assert.match(verify, /APPLE_TEAM_ID\.\$bundle/);
});

// Android: the build job runs all build code with no environment and no secret and makes an unsigned release (the one
// exception the Gradle gate allows). Only the sign job, which checks out nothing but scripts/release at the workflow
// commit, is in android-release; it signs outside Gradle, against a certificate pinned in vars, and verifies before
// upload. PRs rehearse all of it with a throwaway key and no secret.
test('Android: the upload key only in tooling-only jobs, an unsigned build without secrets, signed and verified against the pinned certificate', () => {
  const rel = '.github/workflows/mobile-release-android.yml';
  const workflow = read(repo, rel);
  const on = triggers(rel);
  assert.match(on, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}tag:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/m);
  assert.match(on, /^ {2}pull_request:\n/m);
  assert.match(on, /\n {6}- "scripts\/release\/mobile-release-target\.sh"\n/);
  assert.doesNotMatch(on, /^ {2}(push|pull_request_target|workflow_run):/m);
  assert.doesNotMatch(workflow, /continue-on-error|secrets: inherit/);
  assert.deepEqual(jobIds(workflow), ['plan', 'build', 'sign']);
  // Every secret and variable reference is gated on workflow_dispatch, so a PR run never reads one.
  const refs = workflow.match(/\$\{\{[^}]*\b(?:secrets|vars)\.[^}]*\}\}/g) ?? [];
  assert.ok(refs.length >= 10, refs.join('\n'));
  for (const ref of refs) assert.match(ref, /^\$\{\{ github\.event_name == 'workflow_dispatch' && (?:secrets|vars)\.[A-Z0-9_]+ \|\| [^}]+ \}\}$/, ref);

  const plan = jobText(workflow, 'plan');
  assert.match(plan, /\n {4}if: github\.event_name == 'workflow_dispatch'\n/);
  assert.match(plan, /\n {4}environment: android-release\n/);
  assert.match(plan, /EXPECTED: \$\{\{ github\.repository \}\}\/\.github\/workflows\/mobile-release-android\.yml@refs\/heads\/main/);
  assert.match(plan, /if \[ "\$GITHUB_REF" != refs\/heads\/main \] \|\| \[ "\$WORKFLOW_REF" != "\$EXPECTED" \]; then/);
  assert.ok(plan.indexOf('Require the release workflow from main') < plan.indexOf('${{ github.event_name == \'workflow_dispatch\' && secrets.'));
  assert.match(stepNamed(plan, 'Check out the release tooling'), /ref: \$\{\{ github\.workflow_sha \}\}\n\s+sparse-checkout: scripts\/release\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  const planOrder = ['Require the release workflow from main', 'Check out the release tooling', 'Resolve target commit', 'Check signing secrets', 'Check the Play service account']
    .map(name => plan.indexOf(`- name: ${name}\n`));
  assert.ok(planOrder.every(index => index !== -1), `plan steps: ${planOrder}`);
  assert.deepEqual([...planOrder].sort((a, b) => a - b), planOrder);
  const resolveStep = stepNamed(plan, 'Resolve target commit');
  assert.match(resolveStep, /\n\s+id: target\n/);
  assert.match(resolveStep, /\n\s+TAG: \$\{\{ inputs\.tag \}\}\n/);
  assert.match(resolveStep, /run: scripts\/release\/mobile-release-target\.sh resolve -- "\$TAG"\n/);
  assert.doesNotMatch(resolveStep, /secrets\.|vars\./);
  assert.ok(plan.indexOf('secrets.') > plan.indexOf('- name: Resolve target commit\n'), 'no secret is referenced before the target is resolved');
  for (const output of ['sha', 'version']) assert.match(plan, new RegExp(`\\n {6}${output}: \\$\\{\\{ steps\\.target\\.outputs\\.${output} \\}\\}\\n`));
  assert.deepEqual([...new Set(withoutComments(plan).match(/[\w./-]*scripts\/release\/[\w.-]+/g))], ['scripts/release/mobile-release-target.sh', 'scripts/release/android-signing.sh']);
  assert.match(stepNamed(plan, 'Check signing secrets'), /run: scripts\/release\/android-signing\.sh check\n/);
  assert.match(stepNamed(plan, 'Check signing secrets'), /vars\.ANDROID_UPLOAD_CERT_SHA256/);
  assert.match(stepNamed(plan, 'Check the Play service account'), /secrets\.PLAY_SERVICE_ACCOUNT_JSON/);
  assert.doesNotMatch(withoutComments(plan), PROJECT_CODE);

  // The build job: bun, Capacitor and Gradle with no environment and nothing secret, unsigned by explicit override.
  const build = jobText(workflow, 'build');
  assert.match(build, /\n {4}needs: plan\n/);
  assert.match(build, /needs\.plan\.result == 'success' \|\| \(github\.event_name == 'pull_request' && needs\.plan\.result == 'skipped'\)/);
  assert.doesNotMatch(withoutComments(build), /environment:|secrets\.|vars\.|keytool|jarsigner|apksigner|ANDROID_KEY/);
  // Releases build the commit plan resolved; PR rehearsals keep the default checkout.
  assert.equal((build.match(/uses: actions\/checkout@/g) ?? []).length, 1);
  assert.match(build, /uses: actions\/checkout@[0-9a-f]{40} # v\S+\n\s+with:\n\s+ref: \$\{\{ github\.event_name == 'workflow_dispatch' && needs\.plan\.outputs\.sha \|\| '' \}\}\n\s+persist-credentials: false\n/);
  const gradle = stepNamed(build, 'Build the unsigned AAB and APK');
  assert.match(gradle, /EXO_UNSIGNED_RELEASE: "true"/);
  assert.match(gradle, /run: \.\/gradlew --no-daemon bundleRelease assembleRelease --console=plain/);
  assert.match(stepNamed(build, 'Sync Capacitor (bundled web app, no dev server)'), /EXO_DEV_SERVER_URL: ""/);
  assert.match(stepNamed(build, 'Hand the unsigned build to the sign job'), /name: exo-android-unsigned\n/);

  // The sign job: android-release only for releases, its one checkout is the release tooling, no project code.
  const sign = jobText(workflow, 'sign');
  assert.match(sign, /\n {4}needs: \[plan, build\]\n/);
  assert.match(sign, /\n {4}if: \$\{\{ !cancelled\(\) && needs\.build\.result == 'success' && \(needs\.plan\.result == 'success' \|\| \(github\.event_name == 'pull_request' && needs\.plan\.result == 'skipped'\)\) \}\}\n/);
  assert.match(sign, /environment: \$\{\{ github\.event_name == 'workflow_dispatch' && 'android-release' \|\| '' \}\}/);
  assert.equal((sign.match(/uses: actions\/checkout@/g) ?? []).length, 1);
  assert.match(stepNamed(sign, 'Check out the release tooling'), /ref: \$\{\{ github\.workflow_sha \}\}\n\s+sparse-checkout: scripts\/release\n\s+fetch-depth: \$\{\{ github\.event_name == 'workflow_dispatch' && '0' \|\| '1' \}\}\n\s+persist-credentials: false/);
  assert.doesNotMatch(withoutComments(sign), PROJECT_CODE);
  assert.deepEqual([...new Set(withoutComments(sign).match(/[\w./-]*scripts\/release\/[\w.-]+/g))], ['scripts/release/mobile-release-target.sh', 'scripts/release/android-signing.sh', 'scripts/release/verify-android-release.sh']);
  // Before any secret: the target commit is checked again, and the build's version must be the verified commit's.
  const provenance = stepNamed(sign, 'Verify target provenance');
  assert.match(provenance, /\n\s+id: provenance\n\s+if: env\.RELEASE == 'true'\n/);
  assert.match(provenance, /BUILD_REF: \$\{\{ needs\.plan\.outputs\.sha \}\}\n/);
  assert.match(provenance, /TAG: \$\{\{ inputs\.tag \}\}\n/);
  assert.match(provenance, /WORKFLOW_SHA: \$\{\{ github\.workflow_sha \}\}\n/);
  assert.match(provenance, /run: scripts\/release\/mobile-release-target\.sh verify -- "\$BUILD_REF" "\$TAG"\n/);
  assert.ok(sign.indexOf('secrets.') > sign.indexOf('- name: Verify target provenance\n'), 'no secret is referenced before the provenance check');
  const versionStep = stepNamed(sign, 'Version');
  assert.match(versionStep, /TARGET_VERSION: \$\{\{ steps\.provenance\.outputs\.version \}\}\n/);
  assert.match(versionStep, /if \[ "\$RELEASE" = true \] && \{ \[ -z "\$TARGET_VERSION" \] \|\| \[ "\$NAME" != "\$TARGET_VERSION" \]; \}; then\n\s+echo "::error::/);
  const order = ['Require the release workflow from main', 'Check out the release tooling', 'Verify target provenance', 'Download the unsigned build', 'Version',
    'Sign the AAB and APK', 'Verify the signed AAB and APK', 'Name the release files', 'Upload AAB + APK'].map(name => sign.indexOf(`- name: ${name}\n`));
  assert.ok(order.every(index => index !== -1), `steps: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'main is checked first; verification passes before anything is uploaded');
  assert.ok(sign.indexOf('secrets.') > sign.indexOf('- name: Require the release workflow from main\n'), 'no secret is referenced before the main check');
  for (const name of ['Require the release workflow from main', 'Name the release files', 'Upload AAB + APK']) {
    assert.match(stepNamed(sign, name), /\n\s+if: env\.RELEASE == 'true'\n/, name);
  }
  // Releases verify against the pinned variable, never a digest taken from the keystore secret.
  assert.match(stepNamed(sign, 'Verify the signed AAB and APK'), /CERT_SHA256: \$\{\{ github\.event_name == 'workflow_dispatch' && vars\.ANDROID_UPLOAD_CERT_SHA256 \|\| steps\.sign\.outputs\.rehearsal-cert-sha256 \}\}/);
  assert.match(stepNamed(sign, 'Verify the signed AAB and APK'), /scripts\/release\/verify-android-release\.sh /);
  // Play: the verified AAB, to the internal track of xyz.tinycloud.home, by a pinned action.
  const play = stepNamed(sign, 'Upload the AAB to Google Play (internal testing)');
  assert.ok(sign.indexOf('- name: Upload the AAB to Google Play (internal testing)\n') > sign.indexOf('- name: Upload AAB + APK\n'), 'Play gets the AAB after the artifact is archived');
  assert.match(play, /\n\s+if: env\.RELEASE == 'true'\n/);
  assert.match(play, /uses: r0adkll\/upload-google-play@[0-9a-f]{40} # v/);
  assert.match(play, /packageName: xyz\.tinycloud\.home\n/);
  assert.match(play, /releaseFiles: \$\{\{ runner\.temp \}\}\/signed\/app-release\.aab\n/);
  assert.match(play, /tracks: internal\n/);
  assert.match(play, /status: completed\n/);

  // Signing outside Gradle, passwords from the environment only.
  const signing = read(repo, 'scripts/release/android-signing.sh');
  assert.match(signing, /apksigner" sign --ks "\$ANDROID_KEYSTORE_FILE" --ks-key-alias "\$ANDROID_KEY_ALIAS" \\\n\s+--ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD/);
  assert.match(signing, /jarsigner -keystore "\$ANDROID_KEYSTORE_FILE" -storepass:env ANDROID_KEYSTORE_PASSWORD -keypass:env ANDROID_KEY_PASSWORD/);
  assert.doesNotMatch(signing, /pass:\$|-storepass "|--ks-pass pass:/);

  // The Gradle gate: signed by Gradle with all four inputs, or unsigned only with EXO_UNSIGNED_RELEASE=true and none.
  const gate = read(repo, 'mobile/android/app/build.gradle');
  assert.match(gate, /def signGradleRelease = !unsignedRelease && missingReleaseSigning\.isEmpty\(\)/);
  assert.match(gate, /if \(signGradleRelease\) \{\n\s+signingConfig signingConfigs\.release/);
  assert.match(gate, /if \(unsignedReleaseInput != null && unsignedReleaseInput != 'true'\) \{\n\s+throw new GradleException/);
  assert.match(gate, /if \(unsigned\) \{\n\s+if \(!present\.isEmpty\(\)\) \{\n\s+throw new GradleException/);
  assert.match(gate, /\} else \{\n\s+if \(!missing\.isEmpty\(\)\) \{\n\s+throw new GradleException\("Refusing to build an unsigned Exo release/);
  assert.match(gate, /if \(server\?\.url\) \{/, 'the dev-server check applies to unsigned releases too');
  assert.match(gate, /task\.name == 'preReleaseBuild'\) \{\n\s+task\.dependsOn verifyExoRelease/);
  assert.match(gate, /versionName exoVersionName/);
  assert.match(gate, /parse\(rootProject\.file\('\.\.\/\.\.\/frontend\/package\.json'\)\)\.version/);
});

// Run the release branch of the real "Sign the AAB and APK" step: without the pinned certificate it refuses before a
// keystore is written or anything is signed.
test('the Android sign step refuses a release without vars.ANDROID_UPLOAD_CERT_SHA256', t => {
  const workflow = read(repo, '.github/workflows/mobile-release-android.yml');
  const script = stepScript(jobText(workflow, 'sign'), 'Sign the AAB and APK');
  const temp = tempDir(t);
  const secrets = { ANDROID_KEYSTORE_B64: 'AAAA', ANDROID_KEYSTORE_PASSWORD: 'p', ANDROID_KEY_ALIAS: 'exo-upload', ANDROID_KEY_PASSWORD: 'p' };
  const step = env => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, RELEASE: 'true', RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, 'out'), GITHUB_STEP_SUMMARY: join(temp, 'summary'), ...env },
  });
  const missing = step({ ...secrets, ANDROID_UPLOAD_CERT_SHA256: '' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::Android release signing is not set up: the android-release environment is missing ANDROID_UPLOAD_CERT_SHA256 /);
  assert.equal(existsSync(join(temp, 'android-signing')), false, 'the key directory is removed');
  const malformed = step({ ...secrets, ANDROID_UPLOAD_CERT_SHA256: 'AB:CD' });
  assert.equal(malformed.status, 1);
  assert.match(malformed.stdout, /::error::ANDROID_UPLOAD_CERT_SHA256 must be the upload certificate's SHA-256/);
});

test('android-signing.sh check names what is missing; sign refuses a key that is not the pinned certificate', t => {
  const signing = (env, ...args) => spawnSync('bash', [join(repo, 'scripts/release/android-signing.sh'), ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  const none = signing({}, 'check');
  assert.equal(none.status, 1);
  assert.match(none.stdout, /is missing ANDROID_KEYSTORE_B64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD ANDROID_UPLOAD_CERT_SHA256 /);
  const good = { ANDROID_KEYSTORE_B64: 'x', ANDROID_KEYSTORE_PASSWORD: 'x', ANDROID_KEY_ALIAS: 'x', ANDROID_KEY_PASSWORD: 'x', ANDROID_UPLOAD_CERT_SHA256: 'AB:'.repeat(31) + 'AB' };
  assert.equal(signing(good, 'check').status, 0);
  assert.equal(signing(good, 'nope').status, 2);

  const dir = tempDir(t);
  for (const name of ['app-release-unsigned.apk', 'app-release-unsigned.aab']) writeFileSync(join(dir, name), 'not signed');
  const args = ['sign', join(dir, 'app-release-unsigned.apk'), join(dir, 'app-release-unsigned.aab'), join(dir, 'signed'), 'ab'.repeat(32)];
  assert.match(signing({}, 'sign', join(dir, 'missing.apk'), ...args.slice(2)).stdout, /::error::no unsigned APK at/);
  assert.match(signing({}, ...args).stdout, /::error::ANDROID_KEYSTORE_FILE is required/);
  if (spawnSync('keytool', ['-help']).error) return t.skip('keytool not installed');
  const keystore = join(dir, 'upload.jks');
  const key = { ANDROID_KEYSTORE_FILE: keystore, ANDROID_KEYSTORE_PASSWORD: 'throwaway-pass', ANDROID_KEY_ALIAS: 'exo-upload', ANDROID_KEY_PASSWORD: 'throwaway-pass' };
  const made = spawnSync('keytool', ['-genkeypair', '-keystore', keystore, '-storetype', 'PKCS12', '-alias', 'exo-upload', '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', '1', '-dname', 'CN=release test', '-storepass:env', 'ANDROID_KEYSTORE_PASSWORD', '-keypass:env', 'ANDROID_KEYSTORE_PASSWORD'], { env: { ...process.env, ...key } });
  assert.equal(made.status, 0, String(made.stderr));
  const wrong = signing(key, ...args);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stdout, /::error::the keystore's certificate is [0-9a-f]{64}, not the pinned upload certificate (?:ab){32} \(ANDROID_UPLOAD_CERT_SHA256\)\. Refusing to sign\./);
  assert.equal(existsSync(join(dir, 'signed')), false, 'nothing is signed');
  assert.match(signing({ ...key, ANDROID_KEYSTORE_PASSWORD: 'wrong' }, ...args).stdout, /::error::cannot open key ANDROID_KEY_ALIAS in the keystore/);
});

// mobile-release-target.sh: the commit a TestFlight or Play internal testing run builds and signs. An origin with a
// stable and a beta release tag on main, a later untagged main commit, a tag off main and a tag whose
// frontend/package.json is another version; the release tooling checkout is a clone of it.
function mobileTargetRepo(t) {
  const origin = tempDir(t);
  initRepo(origin);
  const frontend = version => write(origin, 'frontend/package.json', `${JSON.stringify({ name: '@tinychat/frontend', version, private: true }, null, 2)}\n`);
  frontend('0.3.0-beta.2');
  const beta = commitAll(origin, 'chore(release): beta versions');
  git(origin, 'tag', '-a', '@tinychat/frontend@0.3.0-beta.2', '-m', 'beta', beta);
  frontend('0.3.0');
  const stable = commitAll(origin, 'chore(release): stable versions');
  git(origin, 'tag', '-a', '@tinychat/frontend@0.3.0', '-m', 'stable', stable);
  git(origin, 'tag', '-a', '@tinychat/frontend@0.3.1', '-m', 'wrong version', stable);
  write(origin, 'README.md', 'later\n');
  const later = commitAll(origin, 'later main work');
  git(origin, 'checkout', '-q', '-b', 'feature');
  frontend('0.4.0');
  const off = commitAll(origin, 'off main');
  git(origin, 'tag', '-a', '@tinychat/frontend@0.4.0', '-m', 'off main', off);
  git(origin, 'checkout', '-q', 'main');
  const renamed = tempDir(t);
  initRepo(renamed);
  write(renamed, 'frontend/package.json', '{"name":"@tinychat/web","version":"0.3.0"}\n');
  const other = commitAll(renamed, 'another package');
  git(renamed, 'tag', '-a', '@tinychat/frontend@0.3.0', '-m', 'renamed', other);
  const clone = join(tempDir(t), 'clone');
  git(origin, 'clone', '-q', '--no-tags', '--single-branch', '--branch', 'main', origin, clone);
  return { origin, renamed, clone, beta, stable, later, off, other };
}
const mobileTarget = (cwd, args, env = {}) => spawnSync('bash', [join(repo, 'scripts/release/mobile-release-target.sh'), ...args], {
  cwd,
  encoding: 'utf8',
  env: { PATH: process.env.PATH, ...env },
});
const targetOutputs = text => Object.fromEntries(text.trim().split('\n').map(line => line.split('=')));

test('mobile-release-target.sh resolve builds a release tag\'s commit of main, or the dispatched commit of main', t => {
  const { origin, renamed, clone, beta, stable, later, off, other } = mobileTargetRepo(t);
  const out = join(tempDir(t), 'output');
  const resolve = (args, env = {}) => mobileTarget(clone, ['resolve', ...args], { GITHUB_OUTPUT: out, ...env });
  const refused = (result, pattern) => {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`::error::${pattern}`));
  };

  // A stable tag: fetched with main into the tooling clone, which had no tags.
  writeFileSync(out, '');
  const ok = resolve(['@tinychat/frontend@0.3.0']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(targetOutputs(read(out, '')), { sha: stable, version: '0.3.0', 'short-version': '0.3.0' });
  assert.deepEqual(targetOutputs(ok.stdout), { sha: stable, version: '0.3.0', 'short-version': '0.3.0' });
  const betaRun = resolve(['@tinychat/frontend@0.3.0-beta.2']);
  assert.equal(betaRun.status, 0, betaRun.stdout + betaRun.stderr);
  assert.deepEqual(targetOutputs(betaRun.stdout), { sha: beta, version: '0.3.0-beta.2', 'short-version': '0.3.0' });
  // The local flags: another main ref, no fetch.
  const local = mobileTarget(origin, ['resolve', '--main', 'main', '--no-fetch', '@tinychat/frontend@0.3.0']);
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.equal(targetOutputs(local.stdout).sha, stable);

  // No tag (a manual dispatch): GITHUB_SHA, on main.
  const manual = resolve([''], { GITHUB_SHA: later });
  assert.equal(manual.status, 0, manual.stdout + manual.stderr);
  assert.deepEqual(targetOutputs(manual.stdout), { sha: later, version: '0.3.0', 'short-version': '0.3.0' });
  // The tag argument is always passed ("" for none).
  assert.equal(resolve([], { GITHUB_SHA: later }).status, 2);
  refused(resolve([''], { GITHUB_SHA: later.slice(0, 12) }), 'GITHUB_SHA must be a full commit SHA');
  refused(resolve([''], {}), 'GITHUB_SHA must be a full commit SHA');
  refused(resolve([''], { GITHUB_SHA: off }), `commit ${off} is not on main \\(origin/main\\)`);
  refused(resolve([''], { GITHUB_SHA: 'f'.repeat(40) }), `unknown commit ${'f'.repeat(40)}`);
  refused(mobileTarget(origin, ['resolve', '--main', 'main', '--no-fetch', ''], { GITHUB_SHA: off }), `commit ${off} is not on main \\(main\\)`);

  // Bad format, missing tag, off main, mismatched or foreign frontend/package.json.
  for (const bad of ['exo-desktop@0.3.0', '@tinychat/frontend@0.3', '@tinychat/frontend@0.3.0-rc.1', '@tinychat/frontend@v0.3.0', '@tinychat/frontend@0.3.0 ', '--main']) {
    assert.notEqual(resolve([bad]).status, 0, bad);
  }
  refused(resolve(['@tinychat/frontend@0.3.0-rc.1']), 'tag must be @tinychat/frontend@X\\.Y\\.Z or @tinychat/frontend@X\\.Y\\.Z-beta\\.N');
  refused(resolve(['@tinychat/frontend@9.9.9']), 'cannot fetch main and @tinychat/frontend@9\\.9\\.9 from origin');
  refused(mobileTarget(origin, ['resolve', '--main', 'main', '--no-fetch', '@tinychat/frontend@9.9.9']), 'no tag @tinychat/frontend@9\\.9\\.9');
  refused(resolve(['@tinychat/frontend@0.4.0']), `commit of @tinychat/frontend@0\\.4\\.0 ${off} is not on main`);
  refused(resolve(['@tinychat/frontend@0.3.1']), `frontend/package.json at ${stable} has version 0\\.3\\.0, not 0\\.3\\.1`);
  refused(mobileTarget(renamed, ['resolve', '--main', 'main', '--no-fetch', '@tinychat/frontend@0.3.0']), `frontend/package.json at ${other} is '@tinychat/web', not @tinychat/frontend`);
  refused(mobileTarget(clone, ['resolve', '--main', 'nope', '--no-fetch', '@tinychat/frontend@0.3.0']), 'unknown main ref nope');
  assert.equal(mobileTarget(clone, ['resolve', 'a', 'b']).status, 2);
  assert.equal(mobileTarget(clone, ['nope']).status, 2);

  // Options only before the positional arguments: after the first one (or --), every argument is positional, so an
  // input that looks like an option is a tag and fails closed.
  assert.equal(resolve(['--', ''], { GITHUB_SHA: later }).status, 0);
  assert.equal(resolve(['-x'], { GITHUB_SHA: later }).status, 2);
  refused(resolve(['--', '--no-fetch'], { GITHUB_SHA: later }), 'tag must be @tinychat/frontend@X\\.Y\\.Z');
  refused(resolve(['--', '--'], { GITHUB_SHA: later }), 'tag must be @tinychat/frontend@X\\.Y\\.Z');
  assert.equal(resolve(['--no-fetch'], { GITHUB_SHA: later }).status, 2);
  assert.equal(resolve(['--'], { GITHUB_SHA: later }).status, 2);
  refused(mobileTarget(origin, ['resolve', '--main', 'main', '--no-fetch', '--', '--no-fetch'], { GITHUB_SHA: later }), 'tag must be');
  // An option after the tag is an extra positional argument.
  assert.equal(mobileTarget(origin, ['resolve', '@tinychat/frontend@0.3.0', '--no-fetch']).status, 2);
});

test('mobile-release-target.sh verify signs only the tag\'s commit of main from a workflow commit of main', t => {
  const { origin, renamed, clone, beta, stable, later, off, other } = mobileTargetRepo(t);
  const verify = (args, env = {}) => mobileTarget(clone, ['verify', ...args], { WORKFLOW_SHA: later, ...env });
  const refused = (result, pattern) => {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`::error::Refusing to sign: ${pattern}`));
  };

  const ok = verify([stable, '@tinychat/frontend@0.3.0']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(targetOutputs(ok.stdout), { sha: stable, version: '0.3.0', 'short-version': '0.3.0' });
  const betaRun = verify([beta, '@tinychat/frontend@0.3.0-beta.2']);
  assert.equal(betaRun.status, 0, betaRun.stdout + betaRun.stderr);
  assert.deepEqual(targetOutputs(betaRun.stdout), { sha: beta, version: '0.3.0-beta.2', 'short-version': '0.3.0' });
  // Empty tag (a manual dispatch): the commit and its version only.
  const manual = verify([later, '']);
  assert.equal(manual.status, 0, manual.stdout + manual.stderr);
  assert.deepEqual(targetOutputs(manual.stdout), { sha: later, version: '0.3.0', 'short-version': '0.3.0' });
  const out = join(tempDir(t), 'output');
  writeFileSync(out, '');
  assert.equal(mobileTarget(origin, ['verify', '--main', 'main', '--no-fetch', stable, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: later, GITHUB_OUTPUT: out }).status, 0);
  assert.deepEqual(targetOutputs(read(out, '')), { sha: stable, version: '0.3.0', 'short-version': '0.3.0' });

  refused(verify([stable, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: '' }), 'WORKFLOW_SHA must be the workflow\'s full commit SHA');
  refused(verify([stable, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: later.slice(0, 12) }), 'WORKFLOW_SHA must be the workflow\'s full commit SHA');
  refused(verify([stable.slice(0, 12), '@tinychat/frontend@0.3.0']), 'the build ref must be a full commit SHA');
  refused(verify(['', '@tinychat/frontend@0.3.0']), 'the build ref must be a full commit SHA');
  refused(verify([stable, 'exo-desktop@0.3.0']), 'tag must be @tinychat/frontend@X\\.Y\\.Z');
  refused(verify([stable, '@tinychat/frontend@9.9.9']), 'cannot fetch main and @tinychat/frontend@9\\.9\\.9');
  refused(mobileTarget(origin, ['verify', '--main', 'main', '--no-fetch', stable, '@tinychat/frontend@9.9.9'], { WORKFLOW_SHA: later }), 'no tag @tinychat/frontend@9\\.9\\.9');
  // An off-main workflow commit or build commit, a tag on another commit, a mismatched or foreign package.json.
  refused(mobileTarget(origin, ['verify', '--main', 'main', '--no-fetch', stable, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: off }), `workflow commit ${off} is not on main`);
  refused(verify([stable, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: off }), `workflow commit ${off} is not on main \\(origin/main\\)`);
  refused(verify([stable, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: 'f'.repeat(40) }), `unknown workflow commit ${'f'.repeat(40)}`);
  refused(verify([off, '']), `build commit ${off} is not on main`);
  refused(mobileTarget(origin, ['verify', '--main', 'main', '--no-fetch', off, '@tinychat/frontend@0.4.0'], { WORKFLOW_SHA: later }), `build commit ${off} is not on main`);
  refused(verify([later, '@tinychat/frontend@0.3.0']), `@tinychat/frontend@0\\.3\\.0 points at ${stable}, not the build commit ${later}`);
  refused(verify([stable, '@tinychat/frontend@0.3.1']), `frontend/package.json at ${stable} has version 0\\.3\\.0, not 0\\.3\\.1`);
  refused(mobileTarget(renamed, ['verify', '--main', 'main', '--no-fetch', other, '@tinychat/frontend@0.3.0'], { WORKFLOW_SHA: other }), `frontend/package.json at ${other} is '@tinychat/web', not @tinychat/frontend`);
  assert.equal(mobileTarget(clone, ['verify']).status, 2);
  // Both positional arguments are always passed (an empty tag for none).
  assert.equal(verify([stable]).status, 2);

  // Options only before the positional arguments: after the first one (or --), every argument is positional, so an
  // input that looks like an option is a tag and fails closed, with or without --.
  for (const tag of ['--no-fetch', '--']) {
    refused(verify(['--', stable, tag]), 'tag must be @tinychat/frontend@X\\.Y\\.Z');
    refused(verify([stable, tag]), 'tag must be @tinychat/frontend@X\\.Y\\.Z');
    refused(mobileTarget(origin, ['verify', '--main', 'main', '--no-fetch', '--', stable, tag], { WORKFLOW_SHA: later }), 'tag must be');
  }
  assert.notEqual(verify(['--', '--no-fetch', '@tinychat/frontend@0.3.0']).status, 0);
  refused(verify(['--', '--no-fetch', '@tinychat/frontend@0.3.0']), 'the build ref must be a full commit SHA');
  assert.equal(verify(['--no-fetch', '--']).status, 2);
  assert.equal(verify([stable, '@tinychat/frontend@0.3.0', '--no-fetch']).status, 2);
  assert.equal(verify(['--main']).status, 2);
});

test('mobile-release-target.sh is bash, git and jq only, executable, and runs no project code', () => {
  const rel = 'scripts/release/mobile-release-target.sh';
  const script = read(repo, rel);
  assert.match(script, /^#!\/usr\/bin\/env bash\nset -euo pipefail\n|^#!\/usr\/bin\/env bash\n(?:#.*\n)*set -euo pipefail\n/);
  assert.doesNotMatch(script, PROJECT_CODE);
  assert.doesNotMatch(script, /\bnode\b|\bpython3?\b|\bcurl\b|\bgh\b|secrets\./);
  assert.equal(git(repo, 'ls-files', '-s', rel).split(/\s+/)[0], '100755');
});

test('every workflow that runs the Gradle wrapper validates it first, runs it without a daemon, and the distribution is pinned', () => {
  const runs = [];
  for (const name of readdirSync(join(repo, '.github/workflows')).filter(file => /\.ya?ml$/.test(file))) {
    const text = read(repo, `.github/workflows/${name}`);
    for (const id of jobIds(text)) {
      const job = jobText(text, id);
      const calls = withoutComments(job).match(/\.\/gradlew\b.*/g) ?? [];
      if (calls.length === 0) continue;
      runs.push(`${name}:${id}`);
      for (const call of calls) assert.match(call, /^\.\/gradlew --no-daemon /, `${name}:${id}: ${call}`);
      const validation = job.indexOf('uses: gradle/actions/wrapper-validation@');
      assert.ok(validation !== -1 && validation < job.indexOf('./gradlew'), `${name}:${id} validates the wrapper before running it`);
    }
  }
  assert.deepEqual(runs.sort(), ['mobile-release-android.yml:build', 'mobile.yml:android']);
  const properties = read(repo, 'mobile/android/gradle/wrapper/gradle-wrapper.properties');
  assert.match(properties, /^distributionUrl=https\\:\/\/services\.gradle\.org\/distributions\/gradle-[\d.]+-(all|bin)\.zip$/m);
  assert.match(properties, /^distributionSha256Sum=[0-9a-f]{64}$/m);
});

test('the Play listing icon is a 512 px 32-bit PNG', () => {
  const png = readFileSync(join(repo, 'mobile/assets/play-store-icon.png'));
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  assert.deepEqual([png[24], png[25]], [8, 6], 'bit depth 8, color type 6 (RGBA)');
});

test('verify-android-release.sh rejects a missing APK before running any check', t => {
  const result = spawnSync('bash', [join(repo, 'scripts/release/verify-android-release.sh'), join(tempDir(t), 'app-release.apk'), 'app-release.aab', '0.2.0', '1', 'ab'.repeat(32)], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::no APK at/);
});

// Desktop (TinyCloud Home for macOS): the Developer ID certificate and the App Store Connect key are never on a runner that runs
// project or third-party build code. The build job compiles and ad-hoc seals the app with no environment and no secret;
// only the preflight and sign jobs, which check out nothing but scripts/release (and the entitlements) at the workflow
// commit, are in desktop-release. CI runs the sign job as an ad-hoc dry run.
const DESKTOP_PROJECT_CODE = /\bbunx?\b|setup-bun|setup-node|\bnpm\b|\bnpx\b|\bnode\b|node_modules|\bcargo\b|rust-toolchain|rust-cache|tauri (?:build|bundle|dev)|swift build|xcodebuild (?:archive|build)|\.release-tooling/;

test('desktop signing: keys only in tooling-only jobs, the app built with none, signed inside-out and verified before upload', () => {
  const workflow = read(repo, '.github/workflows/desktop-build.yml');
  assert.deepEqual(jobIds(workflow), ['preflight', 'build', 'sign']);
  assert.doesNotMatch(workflow, /continue-on-error|secrets: inherit|vars\./);
  // Every secret reference is gated on inputs.sign, so CI and unsigned releases never resolve one.
  const refs = withoutComments(workflow).match(/\$\{\{[^}]*\bsecrets\.[^}]*\}\}/g) ?? [];
  assert.ok(refs.length >= 15, refs.join('\n'));
  for (const ref of refs) assert.match(ref, /^\$\{\{ inputs\.sign && secrets\.(?:APPLE|TAURI_SIGNING)_[A-Z_]+ \|\| '' \}\}$/, ref);
  const desktopCi = read(repo, '.github/workflows/desktop.yml');
  const artifactExpression = desktopCi.match(/artifact-name: \$\{\{ (.+) \}\}/)?.[1];
  assert.ok(artifactExpression, 'desktop dispatch provides a workflow artifact name');
  const artifactTemplate = artifactExpression.match(/format\('([^']+)', github\.sha\)/g);
  assert.equal(artifactTemplate?.length, 2, 'normal and isolated smoke builds have separate artifact names');
  const template = artifactExpression.match(/inputs\.smoke && format\('([^']+)', github\.sha\) \|\| format\('([^']+)', github\.sha\)/);
  assert.ok(template, 'workflow artifact name supports both smoke and normal dispatch');
  const artifactName = smoke => (smoke ? template[1] : template[2]).replace('{0}', 'abc123');
  assert.equal(artifactName(false), 'exo-macos-arm64-abc123');
  assert.equal(artifactName(true), 'exo-smoke-macos-arm64-abc123');
  const signJob = jobText(workflow, 'sign');
  const build = jobText(workflow, 'build');
  const bundleScript = read(repo, 'scripts/release/desktop-bundle-config.mjs');
  const bundleOutputs = new Set([...bundleScript.matchAll(/setOutput\('([\w-]+)'/g)].map(match => match[1]));
  assertStepOutputsAreDeclared(build, { bundle: bundleOutputs });
  assertJobOutputsAreDeclared(build, `${signJob}\n${workflow}`);
  assert.match(signJob, /\n {4}if: \$\{\{ !inputs\.smoke && !cancelled\(\) && needs\.build\.result == 'success' \}\}\n/);
  const smokePackage = stepNamed(build, 'Package .app');
  assert.match(smokePackage, /"\$app_name-macos-arm64\.app\.zip"/);
  // The build job runs untrusted code: its outputs reach the sign job's scripts only as env, never interpolated.
  assert.match(stepNamed(signJob, 'Unpack the app'), /\n\s+PRODUCT_NAME: \$\{\{ needs\.build\.outputs\.product-name \}\}\n/);
  assert.match(stepNamed(signJob, 'Unpack the app'), /zip="\$RUNNER_TEMP\/exo-build\/macos\/\$PRODUCT_NAME-macos-arm64\.app\.zip"/);
  for (const step of jobSteps(signJob)) {
    const runAt = step.search(/\n\s+run: /);
    if (runAt !== -1) assert.doesNotMatch(step.slice(runAt), /\$\{\{ needs\./, step.split('\n')[0]);
  }
  assert.match(workflow, /signed:\n\s+description: .*\n\s+value: \$\{\{ jobs\.sign\.outputs\.signed \}\}/);
  const tooling = (job, paths) => {
    assert.equal((job.match(/uses: actions\/checkout@/g) ?? []).length, 1, 'one checkout: the release tooling');
    const checkout = stepNamed(job, 'Check out the release tooling');
    assert.match(checkout, /\n\s+ref: \$\{\{ github\.workflow_sha \}\}\n/);
    assert.match(checkout, new RegExp(`\\n\\s+sparse-checkout: \\|\\n${paths.map(path => `\\s+${path.replace(/[./]/g, '\\$&')}\\n`).join('')}\\s+sparse-checkout-cone-mode: false\\n\\s+persist-credentials: false`));
    assert.doesNotMatch(checkout, /\n\s+path:/);
    assert.doesNotMatch(withoutComments(job).replaceAll('node scripts/release/desktop-updater.mjs ', ''), DESKTOP_PROJECT_CODE);
  };
  const scriptsIn = job => [...new Set(withoutComments(job).match(/(?<![\w/.-])scripts\/release\/[\w.-]+/g))].sort();

  // preflight: main's release workflow and every secret present, in seconds, before the macOS build.
  const preflight = jobText(workflow, 'preflight');
  assert.match(preflight, /\n {4}if: inputs\.sign\n/);
  assert.match(preflight, /\n {4}runs-on: \$\{\{ inputs\.inspect-app-id && 'macos-26' \|\| 'ubuntu-latest' \}\}\n/);
  assert.match(preflight, /\n {4}environment: desktop-release\n/);
  tooling(preflight, ['/scripts/release/']);
  assert.match(stepNamed(preflight, 'Check out the release tooling'), /\n\s+fetch-depth: 0\n/);
  assert.deepEqual(scriptsIn(preflight), ['scripts/release/desktop-profile.swift', 'scripts/release/desktop-signing.sh']);
  assert.match(stepNamed(preflight, 'Verify signing provenance'), /run: scripts\/release\/desktop-signing\.sh provenance "\$BUILD_REF"\n/);
  assert.match(stepNamed(preflight, 'Check signing secrets'), /run: scripts\/release\/desktop-signing\.sh check/);
  const inspection = stepNamed(preflight, 'Inspect the desktop App ID');
  assert.match(inspection, /\n\s+if: inputs\.inspect-app-id\n/);
  assert.doesNotMatch(inspection, /APPLE_CERTIFICATE|APPLE_SIGNING_IDENTITY|APPLE_TEAM_ID/);
  assert.match(inspection, /desktop-profile\.swift --inspect-app-id/);
  assert.match(stepNamed(preflight, 'Check signing secrets'), /\n\s+if: \$\{\{ !inputs\.inspect-app-id \}\}\n/);
  assert.ok(preflight.indexOf('secrets.') > preflight.indexOf('- name: Verify signing provenance\n'), 'no secret before the provenance check');

  // build: every build script, never an environment or a secret; ad-hoc sealed in every mode.
  assert.match(build, /\n {4}needs: preflight\n/);
  assert.match(build, /\n {4}if: \$\{\{ !inputs\.inspect-app-id && !cancelled\(\) && \(needs\.preflight\.result == 'success' \|\| \(!inputs\.sign && needs\.preflight\.result == 'skipped'\)\) \}\}\n/);
  assert.doesNotMatch(withoutComments(build), /environment:|secrets\.|vars\.|APPLE_|security import|notarytool|--sign |keychain/);
  const buildOrder = ['Install JS deps', 'Build workspace packages', 'Bundle versions', 'Build the desktop app', 'Bundle the app', 'Check Info.plist',
    'Verify the ad-hoc seal', 'Package .app', 'Upload dmg + app'].map(name => build.indexOf(`- name: ${name}\n`));
  assert.ok(buildOrder.every(index => index !== -1), `build steps: ${buildOrder}`);
  assert.deepEqual([...buildOrder].sort((a, b) => a - b), buildOrder, 'the seal is verified before the app is handed over');
  const bundleStep = stepNamed(build, 'Bundle versions');
  assert.ok(bundleStep.includes('desktop-bundle-config.mjs'), 'bundle step invokes the version/identity generator');
  assert.ok(bundleStep.includes('SMOKE: ${{ inputs.smoke }}'), 'bundle step receives the smoke input');
  const seal = stepNamed(build, 'Verify the ad-hoc seal');
  assert.doesNotMatch(seal, /\n\s+if:|\|\| true/);
  assert.match(seal, /for bundle in "desktop\/src-tauri\/target\/release\/bundle\/macos\/\$\{\{ steps\.bundle\.outputs\.product-name \}\}\.app" "\$mnt\/\$\{\{ steps\.bundle\.outputs\.product-name \}\}\.app"; do\n\s+codesign --verify --deep --strict --verbose=2 "\$bundle"\n/);
  assert.match(stepNamed(build, 'Package .app'), /"\$app_name\.app" "\$app_name-macos-arm64\.app\.zip"/);
  assert.match(stepNamed(build, 'Upload dmg + app'), /name: \$\{\{ env\.BUILD_ARTIFACT \}\}\n/);

  // sign: desktop-release only when signing, its one checkout is the tooling and the entitlements, no project code.
  const sign = jobText(workflow, 'sign');
  assert.match(sign, /\n {4}needs: build\n/);
  const signCondition = sign.match(/^\s+if: \$\{\{\s*([^\n]+?)\s*\}\}\s*$/m)?.[1] ?? '';
  assert.ok(signCondition.includes('!inputs.smoke'), 'smoke artifacts bypass signing');
  assert.ok(signCondition.includes("needs.build.result == 'success'"), 'signing only follows a successful build');
  assert.match(sign, /\n {4}environment: \$\{\{ inputs\.sign && 'desktop-release' \|\| '' \}\}\n/);
  tooling(sign, ['/scripts/release/', '/desktop/src-tauri/Entitlements.plist']);
  assert.deepEqual(scriptsIn(sign), ['scripts/release/desktop-signing.sh', 'scripts/release/desktop-updater.mjs', 'scripts/release/verify-desktop-signing.sh']);
  // The updater signer next to the key is Node's built-ins only: no package, no node_modules.
  const updaterImports = [...read(repo, 'scripts/release/desktop-updater.mjs').matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]);
  assert.ok(updaterImports.length > 0 && updaterImports.every(specifier => specifier.startsWith('node:')), updaterImports.join(', '));
  assert.doesNotMatch(read(repo, 'scripts/release/desktop-updater.mjs'), /\bimport\(|\brequire\(/);
  const updaterOrder = ['Package the signed app', 'Package the updater archive', 'Sign the updater archive', 'Upload the signed dmg + app']
    .map(name => sign.indexOf(`- name: ${name}\n`));
  assert.ok(updaterOrder.every(index => index !== -1), `updater steps: ${updaterOrder}`);
  assert.deepEqual([...updaterOrder].sort((a, b) => a - b), updaterOrder, 'the updater archive is signed after verification and cleanup');
  for (const ref of stepNamed(sign, 'Sign the updater archive').match(/secrets\.\w+/g)) assert.match(ref, /^secrets\.TAURI_SIGNING_PRIVATE_KEY(?:_PASSWORD)?$/);
  const signOrder = ['Check out the release tooling', 'Verify signing provenance', 'Check signing secrets', 'Download the build', 'Unpack the app',
    'Import the Developer ID certificate', 'Write the App Store Connect API key', 'Provision the desktop App ID', 'Sign the app (inside-out)', 'Notarize and staple the app',
    'Build the DMG', 'Notarize and staple the DMG', 'Verify signing and notarization', 'Remove the keychain and the API key',
    'Package the signed app', 'Upload the signed dmg + app'].map(name => sign.indexOf(`- name: ${name}\n`));
  assert.ok(signOrder.every(index => index !== -1), `sign steps: ${signOrder}`);
  assert.deepEqual([...signOrder].sort((a, b) => a - b), signOrder, 'provenance, secrets, app, keychain, sign, notarize, verify, clean up, then upload');
  assert.ok(sign.indexOf('secrets.') > sign.indexOf('- name: Verify signing provenance\n'), 'no secret before the provenance check');
  for (const name of ['Verify signing provenance', 'Check signing secrets', 'Import the Developer ID certificate', 'Provision the desktop App ID', 'Write the App Store Connect API key',
    'Notarize and staple the app', 'Notarize and staple the DMG', 'Verify signing and notarization', 'Package the signed app']) {
    assert.match(stepNamed(sign, name), /\n\s+if: inputs\.sign\n/, name);
  }
  // The dry run runs the same unpack, codesign and hdiutil steps; a signed build never falls back to ad-hoc.
  for (const name of ['Download the build', 'Unpack the app', 'Sign the app (inside-out)', 'Build the DMG']) assert.doesNotMatch(stepNamed(sign, name), /\n\s+if:/, name);
  for (const name of ['Sign the app (inside-out)', 'Build the DMG']) {
    assert.match(stepNamed(sign, name), /if \[ "\$SIGN" != true \]; then IDENTITY=-; elif \[ -z "\$IDENTITY" \]; then echo "::error::APPLE_SIGNING_IDENTITY is empty"; exit 1; fi\n/, name);
  }
  assert.match(stepNamed(sign, 'Sign the app (inside-out)'), /scripts\/release\/desktop-signing\.sh sign "\$EXO_APP" "\$entitlements" "\$IDENTITY" "\$\{EXO_KEYCHAIN:-\}"/);
  assert.match(stepNamed(sign, 'Download the build'), /name: \$\{\{ env\.BUILD_ARTIFACT \}\}\n/);
  const unpack = stepNamed(sign, 'Unpack the app');
  assert.match(unpack, /SHA256: \$\{\{ needs\.build\.outputs\.app-sha256 \}\}/);
  assert.ok(unpack.indexOf('!= "$SHA256"') !== -1 && unpack.indexOf('!= "$SHA256"') < unpack.indexOf('desktop-signing.sh unpack'), 'the hand-off digest is checked before unpacking');
  assert.match(unpack, /desktop-signing\.sh unpack "\$zip" "\$RUNNER_TEMP\/exo-app" "\$PRODUCT_NAME" "\$VERSION" "\$SHORT_VERSION" "\$BUNDLE_VERSION"/);
  // Signed files are named after the product (spaces as hyphens); publish renames them to the plan's asset prefix.
  assert.match(unpack, /echo "EXO_DMG=\$EXO_SIGNED\/\$\{asset\}_\$\{VERSION\}_aarch64\.dmg"/);
  assert.match(stepNamed(sign, 'Package the signed app'), /ditto -c -k --sequesterRsrc --keepParent "\$EXO_APP" "\$EXO_ZIP"/);
  assert.match(stepNamed(sign, 'Notarize and staple the app'), /desktop-signing\.sh notarize "\$EXO_APP" "\$APPLE_API_KEY_PATH"/);
  assert.match(stepNamed(sign, 'Notarize and staple the DMG'), /desktop-signing\.sh notarize "\$EXO_DMG" "\$APPLE_API_KEY_PATH"/);
  assert.match(stepNamed(sign, 'Verify signing and notarization'), /scripts\/release\/verify-desktop-signing\.sh "\$EXO_APP" "\$EXO_DMG" "\$APPLE_TEAM_ID"\n\s+echo "signed=true" >> "\$GITHUB_OUTPUT"/);
  assert.match(sign, /signed: \$\{\{ steps\.verify\.outputs\.signed \|\| 'false' \}\}/);
  const cleanup = stepNamed(sign, 'Remove the keychain and the API key');
  assert.match(cleanup, /\n\s+if: always\(\)\n/);
  assert.match(cleanup, /security delete-keychain "\$EXO_KEYCHAIN"/);
  assert.match(cleanup, /rm -rf "\$RUNNER_TEMP\/exo-signing"/);
  const upload = stepNamed(sign, 'Upload the signed dmg + app');
  assert.match(upload, /\n\s+if: inputs\.sign && steps\.verify\.outputs\.signed == 'true'\n/);
  assert.match(upload, /\n\s+name: \$\{\{ inputs\.artifact-name \}\}\n/);
  assert.equal((sign.match(/upload-artifact@/g) ?? []).length, 1);

  // Apple's tools only, inside-out, never --deep when signing.
  const script = read(repo, 'scripts/release/desktop-signing.sh');
  for (const line of withoutComments(script).split('\n').filter(text => /\bcodesign\b.*--deep/.test(text))) assert.match(line, /codesign --verify --deep --strict/, line);
  assert.match(script, /opts=\(--force --options runtime --sign "\$identity"\)/);
  assert.match(script, /codesign "\$\{opts\[@\]\}" --entitlements "\$entitlements" "\$app"/);
  assert.equal((script.match(/--entitlements "\$entitlements"/g) ?? []).length, 1, 'only the app gets the entitlements');
  assert.match(script, /hdiutil create -volname "\$\{bundle%\.app\}" -srcfolder "\$staging" -fs HFS\+ -format UDZO/);
  assert.match(script, /xcrun notarytool submit "\$submit" --key "\$key" --key-id "\$APPLE_API_KEY" --issuer "\$APPLE_API_ISSUER"/);
  assert.match(script, /xcrun stapler staple "\$file"/);
  assert.doesNotMatch(withoutComments(script), DESKTOP_PROJECT_CODE);

  // Releases sign only for an explicit `required`; CI never signs but runs the dry run on signing changes too.
  assert.match(read(repo, '.github/workflows/desktop-release.yml'), /uses: \.\/\.github\/workflows\/desktop-build\.yml\n(?:\s+#.*\n)*\s+secrets: inherit\n\s+with:\n(?:.*\n){2}\s+sign: \$\{\{ needs\.plan\.outputs\.signing == 'required' \}\}\n/);
  const ci = read(repo, '.github/workflows/desktop.yml');
  assert.doesNotMatch(ci, /sign:/);
  const inputSelection = spawnSync('python3', [join(repo, '.github/scripts/test-native-changes.py')], { encoding: 'utf8' });
  assert.equal(inputSelection.status, 0, inputSelection.stdout + inputSelection.stderr);

  const conf = JSON.parse(read(repo, 'desktop/src-tauri/tauri.conf.json'));
  assert.equal(conf.bundle.macOS.hardenedRuntime, true);
  assert.equal(conf.bundle.macOS.entitlements, 'Entitlements.plist');
  assert.match(read(repo, 'desktop/src-tauri/Entitlements.plist'), /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
  assert.equal(conf.bundle.macOS.signingIdentity, undefined, 'the identity comes from CI only, so local builds stay unsigned');
});

const desktopSigning = (args, env = {}, cwd = repo) => spawnSync('bash', [join(repo, 'scripts/release/desktop-signing.sh'), ...args], {
  cwd,
  encoding: 'utf8',
  env: { PATH: process.env.PATH, ...env },
});

test('desktop-signing.sh check names the missing desktop-release secrets and checks their shapes', () => {
  const none = desktopSigning(['check']);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /::error::Desktop signing is not set up: the desktop-release environment is missing APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD\. Nothing was built or signed\./);
  const good = {
    APPLE_CERTIFICATE: Buffer.from('p12').toString('base64'), APPLE_CERTIFICATE_PASSWORD: 'x', APPLE_SIGNING_IDENTITY: 'Developer ID Application: TinyCloud Labs (ABCDE12345)',
    APPLE_TEAM_ID: 'ABCDE12345', APPLE_API_KEY: 'XYZ9876543', APPLE_API_ISSUER: '69a6de7e-1234-47e3-e053-5b8c7c11a4d1', APPLE_API_PRIVATE_KEY: 'x',
    TAURI_SIGNING_PRIVATE_KEY: Buffer.from('key').toString('base64'), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'x',
  };
  assert.equal(desktopSigning(['check'], good).status, 0);
  assert.match(desktopSigning(['check'], { ...good, APPLE_API_ISSUER: '' }).stdout, /is missing APPLE_API_ISSUER\./);
  assert.match(desktopSigning(['check'], { ...good, APPLE_SIGNING_IDENTITY: 'Apple Distribution: TinyCloud Labs (ABCDE12345)' }).stdout, /APPLE_SIGNING_IDENTITY must be the 'Developer ID Application/);
  assert.match(desktopSigning(['check'], { ...good, APPLE_SIGNING_IDENTITY: 'Developer ID Application: TinyCloud Labs (ZZZZZ99999)' }).stdout, /APPLE_SIGNING_IDENTITY must be the 'Developer ID Application/);
  assert.match(desktopSigning(['check'], { ...good, APPLE_TEAM_ID: 'abc' }).stdout, /APPLE_TEAM_ID must be the 10-character Team ID/);
  assert.match(desktopSigning(['check'], { ...good, APPLE_CERTIFICATE: 'not base64!' }).stdout, /APPLE_CERTIFICATE must be base64/);
  assert.match(desktopSigning(['check'], { ...good, TAURI_SIGNING_PRIVATE_KEY: 'not base64!' }).stdout, /TAURI_SIGNING_PRIVATE_KEY must be the content of the `tauri signer generate` key file/);
  assert.equal(desktopSigning(['nope']).status, 2);
});

// The provenance check against a real origin: only main's desktop-release.yml dispatched on main, signing a
// release-tagged commit of main.
test('desktop-signing.sh provenance signs only a release-tagged commit of main from main\'s desktop-release.yml', t => {
  const origin = tempDir(t);
  initRepo(origin);
  write(origin, 'desktop/package.json', '{"version":"0.2.0-beta.3"}\n');
  const release = commitAll(origin, 'chore(release): beta versions');
  git(origin, 'tag', '-a', 'exo-desktop@0.2.0-beta.3', '-m', '0.2.0-beta.3', release);
  write(origin, 'README.md', 'later\n');
  const untagged = commitAll(origin, 'later main work');
  git(origin, 'checkout', '-q', '-b', 'feature');
  write(origin, 'feature.txt', 'x\n');
  const off = commitAll(origin, 'off main');
  git(origin, 'tag', '-a', 'exo-desktop@0.2.0-beta.4', '-m', 'off main', off);
  git(origin, 'checkout', '-q', 'main');
  const clone = join(tempDir(t), 'clone');
  git(origin, 'clone', '-q', origin, clone);
  const repoName = 'TinyCloudLabs/tinychat';
  const env = {
    GITHUB_REPOSITORY: repoName, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    WORKFLOW_REF: `${repoName}/.github/workflows/desktop-release.yml@refs/heads/main`, WORKFLOW_SHA: untagged,
  };
  const provenance = (sha, overrides = {}) => desktopSigning(['provenance', sha], { ...env, ...overrides }, clone);

  const ok = provenance(release);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, new RegExp(`^Signing ${release} \\(exo-desktop@0\\.2\\.0-beta\\.3\\) with ${repoName}/\\.github/workflows/desktop-release\\.yml@refs/heads/main at ${untagged}$`, 'm'));
  const refused = (result, pattern) => {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, new RegExp(`::error::Refusing to sign: ${pattern}`));
  };
  refused(provenance(release, { GITHUB_EVENT_NAME: 'push' }), 'signing runs only in .*desktop-release\\.yml@refs/heads/main dispatched on main');
  refused(provenance(release, { GITHUB_REF: 'refs/heads/feature' }), 'signing runs only in');
  refused(provenance(release, { WORKFLOW_REF: `${repoName}/.github/workflows/desktop-release.yml@refs/heads/feature` }), 'signing runs only in');
  refused(provenance(release, { WORKFLOW_REF: `${repoName}/.github/workflows/desktop.yml@refs/heads/main` }), 'signing runs only in');
  refused(provenance(release, { WORKFLOW_SHA: off }), `workflow commit ${off} is not on main`);
  refused(provenance(release.slice(0, 12)), 'the build ref must be the release commit\'s full SHA');
  refused(provenance(''), 'the build ref must be the release commit\'s full SHA');
  refused(provenance(untagged), `no exo-desktop release tag points at ${untagged}`);
  refused(provenance(off), `${off} is not on main`);
});

// codesign, plutil and ditto stubbed: unpack's checks and sign's inside-out order on a bundle with nested code.
function stubbedMacTools(t) {
  const dir = tempDir(t);
  const bin = join(dir, 'bin');
  write(dir, 'bin/codesign', `#!/usr/bin/env bash
echo "codesign $*" >> "$CODESIGN_LOG"
case " $* " in
  *" -dvvv "*) echo "CodeDirectory v=20500 size=1 flags=0x10002(adhoc,runtime) hashes=1+7 location=embedded" >&2 ;;
  *" --entitlements - "*) cat "$ENTITLEMENTS" ;;
esac
`);
  write(dir, 'bin/plutil', `#!/usr/bin/env bash
if [ "$1" = -lint ]; then exit 0; fi
if [ "$1" = -extract ]; then sed -n "/<key>$2<\\/key>/{n;s/.*<string>\\(.*\\)<\\/string>.*/\\1/p;}" "\${!#}"; exit 0; fi
exit 1
`);
  write(dir, 'bin/ditto', '#!/usr/bin/env bash\n[ "$1" = -x ] && [ "$2" = -k ] && exec tar -xf "$3" -C "$4"\nexit 1\n');
  for (const name of ['codesign', 'plutil', 'ditto']) chmodSync(join(bin, name), 0o755);
  const contents = join(dir, 'src/TinyCloud One.app/Contents');
  write(contents, 'Info.plist', ['<plist><dict>', ...Object.entries({ CFBundleExecutable: 'exo-desktop', CFBundleIdentifier: 'xyz.tinycloud.exo',
    CFBundleShortVersionString: '0.2.0', CFBundleVersion: '200003' }).flatMap(([key, value]) => [`<key>${key}</key>`, `<string>${value}</string>`]), '</dict></plist>', ''].join('\n'));
  const macho = rel => {
    write(contents, rel, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01])); // a 64-bit Mach-O header's start
    chmodSync(join(contents, rel), 0o755);
  };
  for (const rel of ['MacOS/exo-desktop', 'MacOS/helper', 'Frameworks/Foo.framework/Versions/A/Foo', 'Resources/lib/libbar.dylib']) macho(rel);
  symlinkSync('A', join(contents, 'Frameworks/Foo.framework/Versions/Current'));
  symlinkSync('Versions/Current/Foo', join(contents, 'Frameworks/Foo.framework/Foo'));
  write(contents, 'Resources/icon.icns', 'icon');
  write(contents, 'Resources/Res.bundle/Contents/Resources/strings.txt', 'resources only');
  const archive = name => {
    const tar = join(dir, name);
    assert.equal(spawnSync('tar', ['-cf', tar, 'TinyCloud One.app'], { cwd: join(dir, 'src') }).status, 0);
    return tar;
  };
  const log = join(dir, 'codesign.log');
  const env = { PATH: `${bin}:${process.env.PATH}`, CODESIGN_LOG: log, ENTITLEMENTS: join(repo, 'desktop/src-tauri/Entitlements.plist') };
  return { dir, contents, archive, env, log };
}

test('desktop-signing.sh unpack checks the handed-over app before anything signs it', t => {
  const { dir, contents, archive, env } = stubbedMacTools(t);
  const named = (name, tar, ...versions) => desktopSigning(['unpack', tar, join(dir, 'out'), name, ...versions], env);
  const unpack = (tar, ...versions) => named('TinyCloud One', tar, ...versions);
  const good = archive('good.tar');
  const ok = unpack(good, '0.2.0-beta.3', '0.2.0', '200003');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout.trim(), join(dir, 'out/TinyCloud One.app'));
  // The build job's outputs are strings from a job that ran build code: refused unless they look like a name and
  // versions, before they name anything.
  for (const name of ['', '../TinyCloud One', 'TinyCloud/Home', 'TinyCloud One; touch pwned', ' TinyCloud One', 'TinyCloud  Home']) {
    const refused = named(name, good, '0.2.0-beta.3', '0.2.0', '200003');
    assert.equal(refused.status, 1, name);
    assert.match(refused.stdout, /::error::the build reports product name '.*', not words of letters and digits/, name);
    assert.equal(existsSync(join(dir, 'out')), true, 'out is left from the good unpack');
  }
  assert.match(named('Exo', good, '0.2.0-beta.3', '0.2.0', '200003').stdout, /::error::good\.tar holds no Exo\.app/);
  assert.match(unpack(good, '0.2.0-beta.3; touch pwned', '0.2.0', '200003').stdout, /::error::the build reports version '0\.2\.0-beta\.3; touch pwned', not X\.Y\.Z or X\.Y\.Z-beta\.N/);
  assert.match(unpack(good, '0.2.0-beta.3', '0.2.1', '200003').stdout, /::error::the build reports short version '0\.2\.1' for 0\.2\.0-beta\.3/);
  assert.match(unpack(good, '0.2.0-beta.3', '0.2.0', '200004').stdout, /::error::the app is not build 200004/);
  assert.match(unpack(join(dir, 'missing.zip'), '0.2.0-beta.3', '0.2.0', '200003').stdout, /::error::no app archive at/);
  symlinkSync('../../../../etc/passwd', join(contents, 'Resources/escape'));
  const escape = unpack(archive('escape.tar'), '0.2.0-beta.3', '0.2.0', '200003');
  assert.equal(escape.status, 1);
  assert.match(escape.stdout, /::error::symlink TinyCloud One\.app\/Contents\/Resources\/escape points outside the app/);
  chmodSync(join(contents, 'MacOS/exo-desktop'), 0o644);
  rmSync(join(contents, 'Resources/escape'));
  assert.match(unpack(archive('noexec.tar'), '0.2.0-beta.3', '0.2.0', '200003').stdout, /::error::Contents\/MacOS\/exo-desktop lost its executable bit/);
});

test('desktop signing keeps stable entitlements but refuses an unprovisioned beta or build-supplied profile', t => {
  const dir = tempDir(t);
  const app = join(dir, 'TinyCloud One.app');
  const source = join(repo, 'desktop/src-tauri/Entitlements.plist');
  mkdirSync(join(app, 'Contents'), { recursive: true });
  const provision = version => desktopSigning(['provision', app, source, dir], { APPLE_TEAM_ID: 'ABCDE12345', EXO_VERSION: version });
  assert.equal(provision('0.2.0').status, 0);
  assert.deepEqual(readFileSync(join(dir, 'Entitlements.plist')), readFileSync(source));
  const beta = provision('0.2.0-beta.3');
  assert.equal(beta.status, 1);
  assert.match(beta.stdout, /Developer ID signing identity required/);
  write(app, 'Contents/embedded.provisionprofile', 'from the build');
  assert.match(provision('0.2.0-beta.3').stdout, /must not supply a provisioning profile/);
});

test('desktop-signing.sh sign signs nested code deepest first, the app last with the entitlements, never with --deep', t => {
  const { dir, archive, env, log } = stubbedMacTools(t);
  const app = desktopSigning(['unpack', archive('app.tar'), join(dir, 'out'), 'TinyCloud One', '0.2.0-beta.3', '0.2.0', '200003'], env).stdout.trim();
  const entitlements = join(repo, 'desktop/src-tauri/Entitlements.plist');
  const signed = identity => {
    writeFileSync(log, '');
    const result = desktopSigning(['sign', app, entitlements, identity, ...(identity === '-' ? [] : [join(dir, 'exo-signing.keychain-db')])], env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return read(dir, 'codesign.log').trim().split('\n');
  };
  const adHoc = signed('-');
  const signs = adHoc.filter(line => line.includes(' --sign '));
  const target = line => line.slice(line.lastIndexOf(` ${join(dir, 'out')}/`) + 1).replace(`${app}/`, '').replace(app, 'TinyCloud One.app');
  assert.deepEqual(signs.map(target), [
    'Contents/Frameworks/Foo.framework/Versions/A/Foo',
    'Contents/Resources/lib/libbar.dylib',
    'Contents/Frameworks/Foo.framework',
    'Contents/MacOS/helper',
    'TinyCloud One.app',
  ]);
  for (const line of signs) {
    assert.match(line, /^codesign --force --options runtime --sign - --timestamp=none /);
    assert.doesNotMatch(line, /--deep/);
  }
  assert.deepEqual(signs.filter(line => line.includes('--entitlements')).map(target), ['TinyCloud One.app']);
  assert.ok(adHoc.findIndex(line => line.startsWith('codesign --verify --deep --strict')) > adHoc.indexOf(signs.at(-1)), 'verified after signing');

  const developerId = signed('Developer ID Application: TinyCloud Labs (ABCDE12345)').filter(line => line.includes(' --sign '));
  assert.equal(developerId.length, 5);
  for (const line of developerId) {
    assert.match(line, new RegExp(`^codesign --force --options runtime --sign Developer ID Application: TinyCloud Labs \\(ABCDE12345\\) --timestamp --keychain ${join(dir, 'exo-signing.keychain-db').replace(/[.]/g, '\\.')} `));
  }
});

// The real "Sign the app" step: an ad-hoc re-seal in the dry run, a refusal (never an ad-hoc fallback) when signing
// without an identity.
test('the desktop sign step re-seals ad-hoc in the dry run and never signs ad-hoc for a signed build', t => {
  const { dir, archive, env, log } = stubbedMacTools(t);
  const app = desktopSigning(['unpack', archive('app.tar'), join(dir, 'out'), 'TinyCloud One', '0.2.0-beta.3', '0.2.0', '200003'], env).stdout.trim();
  const script = stepScript(jobText(read(repo, '.github/workflows/desktop-build.yml'), 'sign'), 'Sign the app (inside-out)');
  const step = extra => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd: repo, encoding: 'utf8', env: { ...env, EXO_APP: app, ...extra } });
  writeFileSync(log, '');
  const dryRun = step({ SIGN: 'false', IDENTITY: '' });
  assert.equal(dryRun.status, 0, dryRun.stdout + dryRun.stderr);
  assert.match(dryRun.stdout, /TinyCloud One\.app re-sealed ad-hoc inside-out \(4 nested\)/);
  writeFileSync(log, '');
  const missing = step({ SIGN: 'true', IDENTITY: '' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::APPLE_SIGNING_IDENTITY is empty/);
  assert.equal(read(dir, 'codesign.log'), '', 'nothing was signed');
});

test('every recorder invoke is registered, manifested, and granted to recorder capabilities', () => {
  const rustCommands = text => new Set([...text.matchAll(/\b(recorder_[a-z0-9_]+)\b/g)].map(match => match[1]));
  const lib = read(repo, 'desktop/src-tauri/src/lib.rs');
  const handlers = [...lib.matchAll(/generate_handler!\s*\[([\s\S]*?)\]/g)];
  assert.ok(handlers.length >= 2, 'debug and release transcription handlers are present');
  const registered = new Set(handlers.flatMap(([, body]) => [...rustCommands(withoutComments(body))]));
  const buildManifest = read(repo, 'desktop/src-tauri/build.rs');
  const manifestBlock = /AppManifest::new\(\)\.commands\(&\[([\s\S]*?)\]\)/.exec(buildManifest)?.[1];
  assert.ok(manifestBlock, 'Tauri app manifest command allowlist exists');
  const manifested = rustCommands(manifestBlock);
  const permissionName = command => `allow-${command.replaceAll('_', '-')}`;

  for (const command of registered) {
    assert.ok(manifested.has(command), `${command} is in build.rs app manifest`);
    const permissionFile = join(repo, `desktop/src-tauri/permissions/autogenerated/${command}.toml`);
    assert.ok(existsSync(permissionFile), `${command} has an autogenerated permission file`);
    assert.match(readFileSync(permissionFile, 'utf8'), new RegExp(`commands\\.allow = \\["${command}"\\]`));
  }

  const capabilityRoot = join(repo, 'desktop/src-tauri');
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
  const capabilities = walk(capabilityRoot)
    .filter(path => /\/capabilities(?:-[^/]+)?\/[^/]+\.json$/.test(path))
    .map(path => ({ path, value: JSON.parse(readFileSync(path, 'utf8')) }));
  const recorderCapabilities = capabilities.filter(({ value }) =>
    value.permissions.some(permission => typeof permission === 'string' && permission.startsWith('allow-recorder-')));
  assert.ok(recorderCapabilities.length > 0, 'recorder command grants are declared in a capability');
  for (const { path, value } of recorderCapabilities) {
    const granted = new Set(value.permissions);
    for (const command of registered) {
      assert.ok(granted.has(permissionName(command)), `${path} grants ${command}`);
    }
  }

  const sourceFiles = walk(join(repo, 'frontend/src')).filter(path => /\.(?:ts|tsx)$/.test(path));
  const invoked = new Set(sourceFiles.flatMap(path => {
    const source = readFileSync(path, 'utf8');
    return [...source.matchAll(/\binvoke(?:<[^>]*>)?\s*\(\s*["'](recorder_[a-z0-9_]+)["']/g)]
      .map(match => match[1]);
  }));
  for (const command of invoked) {
    assert.ok(registered.has(command), `frontend invoke ${command} is in a Tauri handler`);
  }
});

// Names in the call: the same check for the call_names_* commands. The frontend reaches them through a wrapper
// (`callNamesInvoke`), so an invoke here is any call whose name ends in `invoke` or `Invoke`.
test('every call-names invoke is registered, manifested, and granted with the recorder commands', () => {
  const rustCommands = text => new Set([...text.matchAll(/\b(call_names_[a-z0-9_]+)\b/g)].map(match => match[1]));
  const sorted = commands => [...commands].sort();
  const lib = read(repo, 'desktop/src-tauri/src/lib.rs');
  // The handler lists that hold the commands: the release one and the debug one. Only the release list is
  // compiled in CI, so both are held to the same commands here.
  const handlers = [...lib.matchAll(/generate_handler!\s*\[([\s\S]*?)\]/g)]
    .map(([, body]) => rustCommands(withoutComments(body)))
    .filter(commands => commands.size > 0);
  assert.ok(handlers.length >= 2, 'the debug and the release transcription handlers register the commands');
  const registered = handlers[0];
  for (const commands of handlers) {
    assert.deepEqual(sorted(commands), sorted(registered), 'every handler list registers the same call-names commands');
  }
  const buildManifest = read(repo, 'desktop/src-tauri/build.rs');
  const manifestBlock = /AppManifest::new\(\)\.commands\(&\[([\s\S]*?)\]\)/.exec(buildManifest)?.[1];
  assert.ok(manifestBlock, 'Tauri app manifest command allowlist exists');
  assert.deepEqual(sorted(rustCommands(manifestBlock)), sorted(registered), 'build.rs manifests the registered call-names commands, and no other');
  const permissionName = command => `allow-${command.replaceAll('_', '-')}`;

  for (const command of registered) {
    const permissionFile = join(repo, `desktop/src-tauri/permissions/autogenerated/${command}.toml`);
    assert.ok(existsSync(permissionFile), `${command} has an autogenerated permission file`);
    assert.match(readFileSync(permissionFile, 'utf8'), new RegExp(`commands\\.allow = \\["${command}"\\]`));
  }

  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
  const capabilities = walk(join(repo, 'desktop/src-tauri'))
    .filter(path => /\/capabilities(?:-[^/]+)?\/[^/]+\.json$/.test(path))
    .map(path => ({ path, value: JSON.parse(readFileSync(path, 'utf8')) }));
  const callNamesCapabilities = capabilities.filter(({ value }) =>
    value.permissions.some(permission => typeof permission === 'string' && permission.startsWith('allow-call-names-')));
  assert.ok(callNamesCapabilities.length > 0, 'call-names command grants are declared in a capability');
  for (const { path, value } of callNamesCapabilities) {
    // A grant for a command that is not manifested stops the app at start-up, so the two lists are the same.
    const granted = value.permissions.filter(permission => typeof permission === 'string' && permission.startsWith('allow-call-names-'));
    assert.deepEqual(sorted(granted), sorted([...registered].map(permissionName)), `${path} grants the registered call-names commands, and no other`);
    assert.ok(value.permissions.some(permission => typeof permission === 'string' && permission.startsWith('allow-recorder-')), `${path} is a recorder capability`);
  }

  const sourceFiles = walk(join(repo, 'frontend/src')).filter(path => /\.(?:ts|tsx)$/.test(path));
  const invoked = new Set(sourceFiles.flatMap(path => {
    const source = readFileSync(path, 'utf8');
    return [...source.matchAll(/\b\w*[Ii]nvoke(?:<[^>]*>)?\s*\(\s*["'](call_names_[a-z0-9_]+)["']/g)]
      .map(match => match[1]);
  }));
  assert.ok(invoked.size > 0, 'the frontend invokes call-names commands');
  for (const command of invoked) {
    assert.ok(registered.has(command), `frontend invoke ${command} is in a Tauri handler`);
  }
});

// Who spoke when: the speaking timeline is read through call_names_speaking_read, granted to the main window with
// the other call-names commands. Saving the note (call_names_clear) leaves the timeline, which a new transcription
// needs; deleting the recording's audio (forget) removes it.
test('the speaking timeline command is registered for the main window and the timeline goes with the audio', () => {
  const lib = read(repo, 'desktop/src-tauri/src/lib.rs');
  const handlers = [...lib.matchAll(/generate_handler!\s*\[([\s\S]*?)\]/g)]
    .map(([, body]) => withoutComments(body))
    .filter(body => body.includes('call_names::'));
  assert.ok(handlers.length >= 2, 'the debug and the release handlers register call-names commands');
  for (const body of handlers) {
    assert.match(body, /\bcall_names::call_names_speaking_read\b/, 'each handler list registers call_names_speaking_read');
  }
  assert.match(read(repo, 'desktop/src-tauri/build.rs'), /"call_names_speaking_read"/);
  assert.match(
    read(repo, 'desktop/src-tauri/permissions/autogenerated/call_names_speaking_read.toml'),
    /identifier = "allow-call-names-speaking-read"[\s\S]*commands\.allow = \["call_names_speaking_read"\]/,
  );
  const capability = JSON.parse(read(repo, 'desktop/src-tauri/capabilities-transcription/transcription.json'));
  assert.ok(capability.permissions.includes('allow-call-names-speaking-read'), 'the recorder capability grants it');
  assert.equal(capability.windows, undefined, 'transcription capability omits windows so child webviews get no IPC');
  assert.deepEqual(capability.webviews, ['main'], 'to the main webview only');
  const glue = withoutComments(read(repo, 'desktop/src-tauri/src/call_names.rs'));
  const forget = /fn forget\([\s\S]*?\n\}/.exec(glue)?.[0] ?? '';
  assert.match(forget, /store\.forget\(id\)/, 'deleting the audio forgets the names and the timeline');
  const clear = /fn call_names_clear\([\s\S]*?\n\}/.exec(glue)?.[0] ?? '';
  assert.match(clear, /store\.clear\(&id\)/, 'saving the note clears the names');
  assert.doesNotMatch(clear, /forget|speaking/, 'and leaves the timeline');
  const files = read(repo, 'desktop/src-tauri/src/recorder/files.rs');
  assert.match(files, /fn delete_audio_file[\s\S]*?crate::call_names::forget\(&app, &id\)/, 'the delete hook calls forget');
  const selftest = read(repo, 'desktop/src-tauri/src/ipc_selftest.rs');
  assert.match(selftest, /\["call_names_speaking_read", \{ id: crypto\.randomUUID\(\) \}\]/, 'the IPC self-test invokes it');
});

// Record this call: the call_prompt_* commands. The setting's two go to the main window's recorder capability; the
// tile's three go only to the tile window (`call-prompt`), whose capability grants nothing of the recorder or of
// call-names (the two tests above would then demand all of their commands there).
test('every call-prompt command is registered, manifested, and granted to its own window', () => {
  const rustCommands = text => new Set([...text.matchAll(/\b(call_prompt_[a-z0-9_]+)\b/g)].map(match => match[1]));
  const sorted = commands => [...commands].sort();
  const settingCommands = ['call_prompt_get', 'call_prompt_set'];
  const tileCommands = ['call_prompt_dismiss', 'call_prompt_start', 'call_prompt_state'];
  // The tile's Stop while it shows a recording (the plan's "tile stays during a recording") and Open on double-click.
  tileCommands.push('call_prompt_stop', 'call_prompt_open');
  const lib = read(repo, 'desktop/src-tauri/src/lib.rs');
  const handlers = [...lib.matchAll(/generate_handler!\s*\[([\s\S]*?)\]/g)]
    .map(([, body]) => rustCommands(withoutComments(body)))
    .filter(commands => commands.size > 0);
  assert.ok(handlers.length >= 2, 'the debug and the release transcription handlers register the commands');
  const registered = handlers[0];
  for (const commands of handlers) {
    assert.deepEqual(sorted(commands), sorted(registered), 'every handler list registers the same call-prompt commands');
  }
  for (const command of [...settingCommands, ...tileCommands]) assert.ok(registered.has(command), `${command} is registered`);
  for (const command of registered) {
    assert.ok([...settingCommands, ...tileCommands].includes(command), `${command} is a setting or a tile command`);
  }
  const buildManifest = read(repo, 'desktop/src-tauri/build.rs');
  const manifestBlock = /AppManifest::new\(\)\.commands\(&\[([\s\S]*?)\]\)/.exec(buildManifest)?.[1];
  assert.ok(manifestBlock, 'Tauri app manifest command allowlist exists');
  assert.deepEqual(sorted(rustCommands(manifestBlock)), sorted(registered), 'build.rs manifests the registered call-prompt commands, and no other');
  const permissionName = command => `allow-${command.replaceAll('_', '-')}`;
  for (const command of registered) {
    const permissionFile = join(repo, `desktop/src-tauri/permissions/autogenerated/${command}.toml`);
    assert.ok(existsSync(permissionFile), `${command} has an autogenerated permission file`);
    assert.match(readFileSync(permissionFile, 'utf8'), new RegExp(`commands\\.allow = \\["${command}"\\]`));
  }

  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
  const capabilities = walk(join(repo, 'desktop/src-tauri'))
    .filter(path => /\/capabilities(?:-[^/]+)?\/[^/]+\.json$/.test(path))
    .map(path => ({ path, value: JSON.parse(readFileSync(path, 'utf8')) }));
  const grants = ({ value }) => value.permissions.filter(permission => typeof permission === 'string' && permission.startsWith('allow-call-prompt-'));
  const granting = capabilities.filter(capability => grants(capability).length > 0);
  assert.ok(granting.length > 0, 'call-prompt command grants are declared in a capability');
  const granted = new Set();
  for (const capability of granting) {
    const { path, value } = capability;
    const own = sorted(grants(capability));
    own.forEach(permission => granted.add(permission));
    if (value.windows?.includes('call-prompt')) {
      assert.deepEqual(value.windows, ['call-prompt'], `${path} is the tile window's alone`);
      assert.deepEqual(own, sorted(tileCommands.map(permissionName)), `${path} grants the tile's commands, and no other`);
      assert.ok(!value.permissions.some(permission => typeof permission === 'string' && /^allow-(recorder|call-names)-/.test(permission)), `${path} grants nothing of the recorder or of call-names`);
      for (const denial of ['core:event:deny-emit', 'core:event:deny-emit-to']) {
        assert.ok(value.permissions.includes(denial), `${path} has ${denial}`);
      }
    } else {
      assert.equal(value.windows, undefined, `${path} omits windows so child webviews get no IPC`);
      assert.deepEqual(value.webviews, ['main'], `${path} is the main webview's`);
      assert.deepEqual(own, sorted(settingCommands.map(permissionName)), `${path} grants the setting's commands, and no other`);
      assert.ok(value.permissions.some(permission => typeof permission === 'string' && permission.startsWith('allow-recorder-')), `${path} is a recorder capability`);
    }
  }
  assert.deepEqual(sorted(granted), sorted([...registered].map(permissionName)), 'every registered call-prompt command is granted, and only those');
  assert.match(lib, /include_str!\(\s*"\.\.\/capabilities-transcription\/call-prompt\.json"\s*\)/, 'lib.rs loads the tile capability');

  const sourceFiles = walk(join(repo, 'frontend/src')).filter(path => /\.(?:ts|tsx)$/.test(path));
  const invoked = new Set(sourceFiles.flatMap(path => {
    const source = readFileSync(path, 'utf8');
    return [...source.matchAll(/\b\w*[Ii]nvoke(?:<[^>]*>)?\s*\(\s*["'](call_prompt_[a-z0-9_]+)["']/g)]
      .map(match => match[1]);
  }));
  for (const command of invoked) {
    assert.ok(registered.has(command), `frontend invoke ${command} is in a Tauri handler`);
  }
});

// Local STT on desktop: `recorder_local_stt_start` runs Apple Speech and pinned `tstt` models
// (the recorder test above demands its grant once it is registered). This one fails when the command
// is missing altogether, and checks the frontend reaches it and the IPC self-test probes it.
test('the Parakeet start command is registered, granted, invoked by the frontend, and probed by the IPC self-test', () => {
  const command = 'recorder_local_stt_start';
  const lib = read(repo, 'desktop/src-tauri/src/lib.rs');
  const handlers = [...lib.matchAll(/generate_handler!\s*\[([\s\S]*?)\]/g)]
    .map(([, body]) => withoutComments(body))
    .filter(body => body.includes('recorder::extras::recorder_models_list'));
  assert.ok(handlers.length >= 2, 'the debug and the release transcription handlers');
  for (const body of handlers) assert.match(body, /\blocal::recorder_local_stt_start\b/, 'each transcription handler has recorder_local_stt_start');
  const manifestBlock = /AppManifest::new\(\)\.commands\(&\[([\s\S]*?)\]\)/.exec(read(repo, 'desktop/src-tauri/build.rs'))?.[1] ?? '';
  assert.match(manifestBlock, /"recorder_local_stt_start"/, 'build.rs manifests it');
  assert.match(read(repo, `desktop/src-tauri/permissions/autogenerated/${command}.toml`), /commands\.allow = \["recorder_local_stt_start"\]/);
  const capability = JSON.parse(read(repo, 'desktop/src-tauri/capabilities-transcription/transcription.json'));
  assert.equal(capability.windows, undefined);
  assert.deepEqual(capability.webviews, ['main']);
  assert.ok(capability.permissions.includes('allow-recorder-local-stt-start'), 'the main window may start it');
  assert.match(read(repo, 'frontend/src/lib/voiceNotes/desktop/desktopWhisper.ts'), /\binvoke\(\s*"recorder_local_stt_start"/, 'the queue\'s bridge invokes it');
  const selftest = read(repo, 'desktop/src-tauri/src/ipc_selftest.rs');
  for (const probe of ['recorder_local_stt_start:traversal', 'recorder_local_stt_start:missing']) {
    assert.equal(selftest.split(`"${probe}"`).length - 1, 2, `${probe} is sent and its rejection code asserted`);
  }
});

// exo-update.sh against stub tools: a fake release named the way desktop-release-plan.mjs names
// assets, fake curl/hdiutil/shasum/ditto first on PATH, and a temp HOME, /Applications and TMPDIR.
const EXO_UPDATE_STUBS = {
  curl: `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/curl.log"
out=; url=
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -w|--proto|--proto-redir|--max-redirs) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
emit() { if [ -n "$out" ]; then cat > "$out"; else cat; fi; }
case "$url" in
  https://api.github.com/repos/TinyCloudLabs/tinychat/releases/latest)
    if [ -n "\${STUB_API_REDIRECT:-}" ]; then : | emit; printf '%s' "$STUB_API_REDIRECT"; else printf '{"tag_name": "%s"}\\n' "$STUB_TAG" | emit; fi ;;
  "https://api.github.com/repos/TinyCloudLabs/tinychat/releases?per_page=20") printf '[{"tag_name": "%s"}]\\n' "$STUB_TAG" | emit ;;
  https://github.com/TinyCloudLabs/tinychat/releases/download/*) : | emit; printf '%s/%s' "$STUB_REDIRECT_BASE" "\${url##*/}" ;;
  https://release-assets.githubusercontent.com/fixture/*) f="$STUB_RELEASE/\${url##*/}"; [ -f "$f" ] || exit 22; emit < "$f" ;;
  *) exit 22 ;;
esac
`,
  hdiutil: `#!/bin/bash
printf 'hdiutil %s\\n' "$1" >> "$STUB_LOG/calls.log"
if [ "$1" = attach ]; then
  mnt=; while [ $# -gt 0 ]; do case "$1" in -mountpoint) mnt=$2; shift 2 ;; *) shift ;; esac; done
  cp -R "$STUB_RELEASE/content/." "$mnt/"
  if [ "\${STUB_KILL_AT:-}" = attach ]; then kill -TERM "$PPID"; fi
fi
`,
  ditto: `#!/bin/bash
printf 'ditto\\n' >> "$STUB_LOG/calls.log"
cp -R "$1" "$2"
if [ "\${STUB_KILL_AT:-}" = ditto ]; then kill -TERM "$PPID"; fi
`,
  shasum: `#!/bin/bash
[ "$1" = -a ] && shift 2
if command -v sha256sum >/dev/null; then exec sha256sum "$@"; else exec /usr/bin/shasum -a 256 "$@"; fi
`,
  PlistBuddy: '#!/bin/bash\ncat "$3"\n',
  pgrep: '#!/bin/bash\nexit 1\n',
  osascript: '#!/bin/bash\nexit 0\n',
  open: `#!/bin/bash\nprintf 'open %s\\n' "$1" >> "$STUB_LOG/calls.log"\n`,
};

function runExoUpdate(t, shell, { sums = 'good', redirectBase, apiRedirect, killAt, installed = true, installedAs = 'TinyCloud One.app', releaseApp = 'TinyCloud One.app', releaseDmg, args = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'exo-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(['bin', 'home', 'apps', 'release', 'log', 'tmp'].map((name) => [name, join(root, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  // The release asset desktop-release-plan.mjs names after tauri.conf.json's productName.
  const version = '9.9.9';
  const dmg = releaseDmg ?? `${desktopProduct(readFileSync(join(repo, 'desktop/src-tauri/tauri.conf.json'), 'utf8')).assetName}_${version}_aarch64.dmg`;
  const app = (dir, name, build) => {
    mkdirSync(join(dir, name, 'Contents'), { recursive: true });
    writeFileSync(join(dir, name, 'Contents/Info.plist'), `${build}\n`);
  };
  if (installed) app(dirs.apps, installedAs, 'old-build');
  app(join(dirs.release, 'content'), releaseApp, 'new-build');
  writeFileSync(join(dirs.release, dmg), 'fake dmg bytes');
  const digest = createHash('sha256').update(sums === 'bad' ? 'other bytes' : 'fake dmg bytes').digest('hex');
  writeFileSync(join(dirs.release, 'SHA256SUMS.txt'), `${digest}  ${sums === 'missing' ? 'TinyCloud-One_other_aarch64.dmg' : dmg}\n`);
  for (const [name, body] of Object.entries(EXO_UPDATE_STUBS)) {
    writeFileSync(join(dirs.bin, name), body);
    chmodSync(join(dirs.bin, name), 0o755);
  }
  const result = spawnSync(shell, [join(repo, 'desktop/scripts/exo-update.sh'), ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${dirs.bin}:${process.env.PATH}`, HOME: dirs.home, TMPDIR: dirs.tmp,
      EXO_UPDATE_APPLICATIONS: dirs.apps, EXO_UPDATE_PLISTBUDDY: join(dirs.bin, 'PlistBuddy'),
      STUB_LOG: dirs.log, STUB_RELEASE: dirs.release, STUB_TAG: `exo-desktop@${version}`,
      STUB_REDIRECT_BASE: redirectBase ?? 'https://release-assets.githubusercontent.com/fixture', STUB_KILL_AT: killAt ?? '',
      STUB_API_REDIRECT: apiRedirect ?? '',
    },
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  return {
    status: result.status, stderr: result.stderr,
    calls: read(join(dirs.log, 'calls.log')), curl: read(join(dirs.log, 'curl.log')),
    build: read(join(dirs.apps, existsSync(join(dirs.apps, 'TinyCloud One.app')) ? 'TinyCloud One.app' : installedAs, 'Contents/Info.plist')).trim(),
    apps: readdirSync(dirs.apps).filter((name) => name.endsWith('.app')),
    state: read(join(dirs.home, '.exo-update')).trim(),
    leftovers: [...readdirSync(dirs.apps).filter((name) => name !== 'TinyCloud One.app' && name !== installedAs), ...readdirSync(dirs.tmp)],
  };
}

function assertUntouched(run) {
  assert.notEqual(run.status, 0, run.stderr);
  assert.equal(run.build, 'old-build', 'the installed app is unchanged');
  assert.doesNotMatch(run.calls, /hdiutil attach|ditto|open /, 'nothing is mounted, copied or opened');
  assert.deepEqual(run.leftovers, [], 'no temp files or half-copied apps are left');
}

for (const shell of ['bash', 'sh']) {
  test(`exo-update.sh (${shell}) installs a verified release over HTTPS only`, (t) => {
    const run = runExoUpdate(t, shell);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.build, 'new-build');
    assert.equal(run.state, 'exo-desktop@9.9.9 new-build');
    assert.match(run.calls, /hdiutil attach[\s\S]*ditto[\s\S]*hdiutil detach/);
    assert.match(run.calls, /open /);
    assert.deepEqual(run.leftovers, []);
    for (const call of run.curl.trim().split('\n')) assert.match(call, /--proto =https --proto-redir =https/);
    assert.equal(runExoUpdate(t, shell, { installed: false }).build, 'new-build', 'first install');
    assert.equal(runExoUpdate(t, shell, { args: ['beta'] }).build, 'new-build', 'beta channel');
  });

  test(`exo-update.sh (${shell}) replaces an install from before the rename (Exo.app) with TinyCloud One.app`, (t) => {
    const run = runExoUpdate(t, shell, { installedAs: 'Exo.app' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.build, 'new-build');
    assert.deepEqual(run.apps, ['TinyCloud One.app'], 'the old Exo.app is gone, not left beside the new app');
    assert.deepEqual(run.leftovers, []);
  });

  test(`exo-update.sh (${shell}) replaces TinyCloud Home.app with TinyCloud One.app, from either release`, (t) => {
    const fromNew = runExoUpdate(t, shell, { installedAs: 'TinyCloud Home.app' });
    assert.equal(fromNew.status, 0, fromNew.stderr);
    assert.equal(fromNew.build, 'new-build');
    assert.deepEqual(fromNew.apps, ['TinyCloud One.app'], 'the old TinyCloud Home.app is gone, not left beside the new app');
    assert.deepEqual(fromNew.leftovers, []);
    const fromHomeRelease = runExoUpdate(t, shell, { installedAs: 'TinyCloud Home.app', releaseApp: 'TinyCloud Home.app', releaseDmg: 'TinyCloud-Home_9.9.9_aarch64.dmg' });
    assert.equal(fromHomeRelease.status, 0, fromHomeRelease.stderr);
    assert.equal(fromHomeRelease.build, 'new-build');
    assert.deepEqual(fromHomeRelease.apps, ['TinyCloud One.app']);
    assert.match(fromHomeRelease.curl, /TinyCloud-Home_9\.9\.9_aarch64\.dmg/);
    assert.deepEqual(fromHomeRelease.leftovers, []);
  });

  test(`exo-update.sh (${shell}) still installs a release from before the rename (Exo_<v>_aarch64.dmg holding Exo.app)`, (t) => {
    const run = runExoUpdate(t, shell, { installedAs: 'Exo.app', releaseApp: 'Exo.app', releaseDmg: 'Exo_9.9.9_aarch64.dmg' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.build, 'new-build');
    assert.deepEqual(run.apps, ['TinyCloud One.app']);
    assert.match(run.curl, /Exo_9\.9\.9_aarch64\.dmg/);
    assert.deepEqual(run.leftovers, []);
  });

  test(`exo-update.sh (${shell}) keeps the installed app on a mismatched or missing checksum`, (t) => {
    const bad = runExoUpdate(t, shell, { sums: 'bad' });
    assertUntouched(bad);
    assert.match(bad.stderr, /didn't match its checksum/);
    const missing = runExoUpdate(t, shell, { sums: 'missing' });
    assertUntouched(missing);
    assert.match(missing.stderr, /has no entry for/);
  });

  test(`exo-update.sh (${shell}) refuses redirects off HTTPS or off GitHub's hosts`, (t) => {
    const http = runExoUpdate(t, shell, { redirectBase: 'http://release-assets.githubusercontent.com/fixture' });
    assertUntouched(http);
    assert.match(http.stderr, /isn't HTTPS/);
    const elsewhere = runExoUpdate(t, shell, { redirectBase: 'https://example.com/fixture' });
    assertUntouched(elsewhere);
    assert.match(elsewhere.stderr, /isn't GitHub/);
    const lookup = runExoUpdate(t, shell, { apiRedirect: 'https://example.com/releases/latest' });
    assertUntouched(lookup);
    assert.match(lookup.stderr, /Refusing a download from example\.com/);
    assert.doesNotMatch(lookup.curl, /releases\/download/, 'no asset is fetched after a refused lookup');
  });

  for (const killAt of ['attach', 'ditto']) {
    test(`exo-update.sh (${shell}) detaches, cleans up and keeps the old app when killed after ${killAt}`, (t) => {
      const run = runExoUpdate(t, shell, { killAt });
      assert.equal(run.status, 143, run.stderr);
      assert.equal(run.build, 'old-build');
      assert.match(run.calls, /hdiutil attach[\s\S]*hdiutil detach/, 'the mounted DMG is detached');
      assert.doesNotMatch(run.calls, /open /);
      assert.deepEqual(run.leftovers, []);
    });
  }
}

// A beta tag left on another commit that no GitHub Release ever published (TC-2189): the next beta number is used.
// The real version.mjs runs against a local HTTP stand-in for the GitHub Releases API.
const changesetsInstalled = existsSync(join(repo, 'node_modules/@changesets/cli'));

function runAsync(name, args, env = {}) {
  return new Promise(resolveRun => {
    const child = spawn(process.execPath, [join(repo, 'scripts/release', name), ...args], {
      env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_OUTPUT: '', ALLOW_MAJOR_BETA: '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolveRun({ status, stdout, stderr }));
  });
}

/**
 * `releases`: tag -> HTTP status the by-tag endpoint answers for it (404 when unlisted: that endpoint never shows drafts).
 * `listed`: tag names the paginated releases list holds (drafts included), `pageSize` per page, linked by a `Link: rel="next"` header.
 */
async function githubReleases(t, releases = {}, { listed = [], pageSize = 2, listStatus = 200, listBody } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    const base = `http://127.0.0.1:${server.address().port}`;
    const list = /^\/repos\/TinyCloudLabs\/tinychat\/releases\?(.*)$/.exec(request.url);
    if (list !== null) {
      const page = Number(new URLSearchParams(list[1]).get('page') ?? '1');
      const slice = listed.slice((page - 1) * pageSize, page * pageSize);
      const headers = { 'content-type': 'application/json' };
      if (page * pageSize < listed.length) headers.link = `<${base}/repos/TinyCloudLabs/tinychat/releases?per_page=100&page=${page + 1}>; rel="next"`;
      response.writeHead(listStatus, headers);
      response.end(listBody ?? JSON.stringify(slice.map(tag_name => ({ tag_name, draft: true }))));
      return;
    }
    // The whole tag is ONE route parameter: a literal slash in it is a different route and GitHub answers 404 there.
    const encoded = /^\/repos\/TinyCloudLabs\/tinychat\/releases\/tags\/([^/]+)$/.exec(request.url)?.[1];
    const tagName = encoded === undefined ? '' : decodeURIComponent(encoded);
    const status = encoded === undefined ? 404 : releases[tagName] ?? 404;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(status === 200 ? { tag_name: tagName } : { message: status === 404 ? 'Not Found' : 'error' }));
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  return {
    requests,
    byTag: () => requests.filter(request => request.url.includes('/releases/tags/')),
    env: { GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: 'TinyCloudLabs/tinychat', GH_TOKEN: 'test-token' },
  };
}

// 0.1.0 baselines with `tags` already on that baseline commit, then a merged web + API change ready to be versioned.
function collisionRepo(t, { tags = [], changeset = { '@tinychat/frontend': 'minor', '@tinychat/backend': 'patch' } } = {}) {
  const root = manifests(t);
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  write(root, '.gitignore', 'node_modules\n');
  initRepo(root);
  const baseline = commitAll(root, 'baseline');
  for (const name of tags) git(root, 'tag', '-a', name, '-m', name, baseline);
  write(root, '.changeset/change.md', changesetFile(changeset, 'A change'));
  const head = commitAll(root, 'feat: change (#1)');
  return { root, baseline, head };
}

const versionsOf = root => ['desktop', 'frontend', 'backend'].map(dir => version(root, dir));

test('a beta version with no existing tag keeps its number and never asks GitHub', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root } = collisionRepo(t);
  const github = await githubReleases(t);
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(versionsOf(root), ['0.2.0-beta.0', '0.2.0-beta.0', '0.1.1-beta.0']);
  assert.deepEqual(github.requests, []);
});

test('a beta tag left on another commit with no GitHub Release moves web and desktop to the next beta together', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root } = collisionRepo(t, { tags: ['exo-desktop@0.2.0-beta.0', '@tinychat/frontend@0.2.0-beta.0'] });
  const github = await githubReleases(t);
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^channel=beta$/m);
  assert.deepEqual(versionsOf(root), ['0.2.0-beta.1', '0.2.0-beta.1', '0.1.1-beta.0']);
  assert.match(read(root, 'desktop/src-tauri/Cargo.toml'), /^version = "0\.2\.0-beta\.1"$/m);
  assert.match(read(root, 'desktop/src-tauri/Cargo.lock'), /name = "exo-desktop"\nversion = "0\.2\.0-beta\.1"/);
  for (const dir of ['desktop', 'frontend']) {
    assert.match(read(root, `${dir}/CHANGELOG.md`), /^## 0\.2\.0-beta\.1$/m);
    assert.doesNotMatch(read(root, `${dir}/CHANGELOG.md`), /0\.2\.0-beta\.0/);
  }
  assert.match(read(root, 'backend/CHANGELOG.md'), /^## 0\.1\.1-beta\.0$/m);
  assert.equal(check(root).status, 0);
  assert.ok(github.requests.every(request => request.authorization === 'Bearer test-token'));
  assert.deepEqual(github.byTag().map(request => decodeURIComponent(request.url.split('/tags/')[1])).sort(), ['@tinychat/frontend@0.2.0-beta.0', 'exo-desktop@0.2.0-beta.0']);
});

test('one colliding web/desktop tag still moves the whole fixed group, and skips every taken beta number', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root } = collisionRepo(t, { tags: ['@tinychat/frontend@0.2.0-beta.0', 'exo-desktop@0.2.0-beta.1'] });
  const github = await githubReleases(t);
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(versionsOf(root), ['0.2.0-beta.2', '0.2.0-beta.2', '0.1.1-beta.0']);
  assert.equal(check(root).status, 0);
});

test('a colliding backend tag moves only the backend', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root } = collisionRepo(t, { tags: ['@tinychat/backend@0.1.1-beta.0'] });
  const github = await githubReleases(t);
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(versionsOf(root), ['0.2.0-beta.0', '0.2.0-beta.0', '0.1.1-beta.1']);
  assert.equal(check(root).status, 0);
});

test('a beta tag on another commit that has a GitHub Release fails and versions nothing', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root, head } = collisionRepo(t, { tags: ['@tinychat/frontend@0.2.0-beta.0'] });
  const github = await githubReleases(t, { '@tinychat/frontend@0.2.0-beta.0': 200 });
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@tinychat\/frontend@0\.2\.0-beta\.0 .*GitHub Release/);
  assert.deepEqual(github.byTag().map(request => request.url), ['/repos/TinyCloudLabs/tinychat/releases/tags/%40tinychat%2Ffrontend%400.2.0-beta.0']);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});

test('a GitHub lookup that is not a confirmed 404 fails closed', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root, head } = collisionRepo(t, { tags: ['@tinychat/frontend@0.2.0-beta.0'] });
  const github = await githubReleases(t, { '@tinychat/frontend@0.2.0-beta.0': 500 });
  const failed = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not confirm/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  const discard = () => { git(root, 'reset', '-q', '--hard', 'HEAD'); git(root, 'clean', '-fdq'); };
  discard();
  const unreachable = await runAsync('version.mjs', ['--root', root], { ...github.env, GITHUB_API_URL: 'http://127.0.0.1:1' });
  assert.equal(unreachable.status, 1);
  assert.match(unreachable.stderr, /Could not confirm/);
  discard();
  const noToken = await runAsync('version.mjs', ['--root', root], { ...github.env, GH_TOKEN: '' });
  assert.equal(noToken.status, 1);
  assert.match(noToken.stderr, /Could not confirm/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});

test('a stable version whose tag is on another commit fails, whatever GitHub says', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root } = collisionRepo(t);
  const github = await githubReleases(t);
  assert.equal((await runAsync('version.mjs', ['--root', root], github.env)).status, 0);
  const body = join(root, '..', 'stable-collision.md');
  assert.equal(run('stable-pr.mjs', ['--root', root, '--body', body]).status, 0);
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge release stable', 'release/stable');
  git(root, 'tag', '-a', 'exo-desktop@0.2.0', '-m', 'stale', git(root, 'rev-list', '--max-parents=0', 'HEAD'));
  const before = git(root, 'rev-parse', 'HEAD');
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exo-desktop@0\.2\.0/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), before);
});

test('the Release workflow gives only its version step the token for Release lookups, and persists none', () => {
  const workflow = read(repo, '.github/workflows/release.yml');
  const versionStep = /- name: Version betas[\s\S]*?(?=\n      - name: )/.exec(workflow)[0];
  assert.match(versionStep, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(versionStep, /run: node scripts\/release\/version\.mjs$/m);
  assert.match(workflow, /persist-credentials: false/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf('- name: Version betas')), /GH_TOKEN/);
  assert.match(workflow, /\n    permissions:\n      contents: write[^\n]*\n      pull-requests: write[^\n]*\n      actions: write[^\n]*\n    env:/);
});

test('a draft Release the by-tag endpoint cannot see still counts as a Release, on any page of the list', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root, head } = collisionRepo(t, { tags: ['@tinychat/frontend@0.2.0-beta.0'] });
  const github = await githubReleases(t, {}, { listed: ['exo-desktop@0.1.0', 'exo-desktop@0.1.1', '@tinychat/frontend@0.2.0-beta.0'] });
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@tinychat\/frontend@0\.2\.0-beta\.0 .*GitHub Release/);
  assert.equal(github.byTag().length, 1);
  assert.equal(github.requests.length - 1, 2); // the list was read to its second page, where the draft is
  assert.ok(github.requests.every(request => request.authorization === 'Bearer test-token'));
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});

test('a tag absent from every page of the Releases list is unpublished and the beta moves on', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root } = collisionRepo(t, { tags: ['@tinychat/frontend@0.2.0-beta.0'] });
  const github = await githubReleases(t, {}, { listed: ['exo-desktop@0.1.0', 'exo-desktop@0.1.1', '@tinychat/frontend@0.2.0-beta.00', 'exo-desktop@0.2.0-beta.1'] });
  const result = await runAsync('version.mjs', ['--root', root], github.env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(versionsOf(root), ['0.2.0-beta.1', '0.2.0-beta.1', '0.1.1-beta.0']);
});

test('a Releases list that cannot be read in full fails closed', { skip: !changesetsInstalled && 'bun install first' }, async t => {
  const { root, head } = collisionRepo(t, { tags: ['@tinychat/frontend@0.2.0-beta.0'] });
  for (const options of [{ listStatus: 500 }, { listStatus: 403 }, { listBody: '{"message":"not a list"}' }, { listBody: 'not json' }]) {
    const github = await githubReleases(t, {}, options);
    const result = await runAsync('version.mjs', ['--root', root], github.env);
    assert.equal(result.status, 1, JSON.stringify(options));
    assert.match(result.stderr, /Could not confirm/);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    git(root, 'reset', '-q', '--hard', 'HEAD');
    git(root, 'clean', '-fdq');
  }
});

test('hostServesCommit says whether a web host serves the deployed commit, and why not', async () => {
  const COMMIT = 'a'.repeat(40);
  const answer = (body, init = {}) => async url => {
    assert.equal(new URL(url).pathname, '/version.json');
    assert.equal(new URL(url).searchParams.get('deploy'), COMMIT);
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, ...init });
  };
  assert.deepEqual(await hostServesCommit('tinycloud.one', COMMIT, answer(JSON.stringify({ commit: COMMIT }))), { ok: true, served: COMMIT });
  assert.deepEqual(await hostServesCommit('tinycloud.chat', COMMIT, answer(JSON.stringify({ commit: 'b'.repeat(40) }))), { ok: false, served: 'b'.repeat(40) });
  assert.deepEqual(await hostServesCommit('x', COMMIT, answer(JSON.stringify({ commit: null }))), { ok: false, served: 'no commit' });
  // A domain on another Pages project answers the SPA shell for /version.json.
  const html = await hostServesCommit('home.tinycloud.xyz', COMMIT, answer('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  assert.equal(html.ok, false);
  assert.match(html.served, /text\/html/);
  assert.deepEqual(await hostServesCommit('x', COMMIT, async () => new Response('nope', { status: 503 })), { ok: false, served: 'HTTP 503' });
  const down = await hostServesCommit('x', COMMIT, async () => { throw new Error('connect ECONNREFUSED'); });
  assert.equal(down.ok, false);
  assert.match(down.served, /ECONNREFUSED/);
});

test('explainUnservedHost names the host and tells apart not attached, not bound and an older build', async () => {
  const COMMIT = 'a'.repeat(40);
  const html = { 'content-type': 'text/html; charset=utf-8' };
  const explain = async (host, respond) => {
    const result = await hostServesCommit(host, COMMIT, respond);
    assert.equal(result.ok, false);
    return explainUnservedHost(host, result.served, COMMIT);
  };
  const unattached = await explain('tinycloud.one', async () => { throw new Error('getaddrinfo ENOTFOUND tinycloud.one'); });
  assert.match(unattached, /^tinycloud\.one did not answer \(getaddrinfo ENOTFOUND tinycloud\.one\)/);
  assert.match(unattached, /not attached to the Cloudflare Pages project/);
  const spaShell = await explain('tinycloud.one', async () => new Response('<!doctype html>', { status: 200, headers: html }));
  assert.match(spaShell, /^tinycloud\.one answers but has no version\.json/);
  assert.match(spaShell, /not bound to the Cloudflare Pages project that built a{40}/);
  const missing = await explain('home.tinycloud.xyz', async () => new Response('nope', { status: 404 }));
  assert.match(missing, /^home\.tinycloud\.xyz answers but has no version\.json.*HTTP 404/);
  const edgeError = await explain('tinycloud.one', async () => new Response('bad gateway', { status: 502 }));
  assert.match(edgeError, /^tinycloud\.one answered HTTP 502 for version\.json/);
  assert.doesNotMatch(edgeError, /not bound/);
  const older = await explain('tinycloud.chat', async () => new Response(JSON.stringify({ commit: 'b'.repeat(40) }), { status: 200, headers: { 'content-type': 'application/json' } }));
  assert.match(older, /^tinycloud\.chat serves b{40}, not a{40}: an older build/);
  assert.equal(explainUnservedHost('x', 'no commit', COMMIT), 'x serves a version.json without a commit: it is an older build or another project');
});

test('ios-signing.sh verify_entitlements accepts omitted or exact keychain-access-groups and fails closed otherwise', () => {
  const scriptPath = join(repo, 'scripts/release/ios-signing.sh');
  const team = 'ABCDE12345';
  const appBundle = 'xyz.tinycloud.home';
  const widgetBundle = 'xyz.tinycloud.home.widgets';
  const associatedDomains = ['applinks:tinycloud.one', 'webcredentials:openkey.so'];

  const verify = (bundle, isApp, entitlements) => spawnSync(
    'bash',
    ['-c', 'source "$1"; verify_entitlements "$2" "$3" "$4"', '_', scriptPath, bundle, isApp ? 'true' : 'false', typeof entitlements === 'string' ? entitlements : JSON.stringify(entitlements)],
    { encoding: 'utf8', env: { PATH: process.env.PATH, APPLE_TEAM_ID: team } },
  );

  const appWithoutKag = {
    'application-identifier': `${team}.${appBundle}`,
    'beta-reports-active': true,
    'com.apple.developer.associated-domains': associatedDomains,
    'com.apple.developer.team-identifier': team,
    'get-task-allow': false,
  };
  const appWithKag = { ...appWithoutKag, 'keychain-access-groups': [`${team}.${appBundle}`] };

  const widgetWithoutKag = {
    'application-identifier': `${team}.${widgetBundle}`,
    'beta-reports-active': true,
    'com.apple.developer.team-identifier': team,
    'get-task-allow': false,
  };
  const widgetWithKag = { ...widgetWithoutKag, 'keychain-access-groups': [`${team}.${widgetBundle}`] };

  // Both App and ExoWidgets accept omitted and exact [$APPLE_TEAM_ID.$bundle] keychain-access-groups.
  for (const [label, bundle, isApp, payload] of [
    ['app without keychain-access-groups', appBundle, true, appWithoutKag],
    ['app with exact keychain-access-groups', appBundle, true, appWithKag],
    ['app with unsorted keys', appBundle, true, { 'get-task-allow': false, 'com.apple.developer.team-identifier': team, 'application-identifier': `${team}.${appBundle}`, 'beta-reports-active': true, 'com.apple.developer.associated-domains': associatedDomains }],
    ['widget without keychain-access-groups', widgetBundle, false, widgetWithoutKag],
    ['widget with exact keychain-access-groups', widgetBundle, false, widgetWithKag],
  ]) {
    const res = verify(bundle, isApp, payload);
    assert.equal(res.status, 0, `${label}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, new RegExp(`^${bundle.replaceAll('.', '\\.')}: entitlements \\{`), label);
  }

  // Every wildcard, foreign/empty keychain group, extra key, associated-domains drift, or get-task-allow=true fails closed.
  for (const [label, bundle, isApp, payload] of [
    ['app wildcard keychain group', appBundle, true, { ...appWithoutKag, 'keychain-access-groups': [`${team}.*`] }],
    ['widget wildcard keychain group', widgetBundle, false, { ...widgetWithoutKag, 'keychain-access-groups': [`${team}.*`] }],
    ['app foreign team keychain group', appBundle, true, { ...appWithoutKag, 'keychain-access-groups': [`OTHER99999.${appBundle}`] }],
    ['app cross-bundle keychain group', appBundle, true, { ...appWithoutKag, 'keychain-access-groups': [`${team}.${widgetBundle}`] }],
    ['widget cross-bundle keychain group', widgetBundle, false, { ...widgetWithoutKag, 'keychain-access-groups': [`${team}.${appBundle}`] }],
    ['app multiple keychain groups', appBundle, true, { ...appWithoutKag, 'keychain-access-groups': [`${team}.${appBundle}`, `${team}.extra`] }],
    ['app empty keychain groups', appBundle, true, { ...appWithoutKag, 'keychain-access-groups': [] }],
    ['widget empty keychain groups', widgetBundle, false, { ...widgetWithoutKag, 'keychain-access-groups': [] }],
    ['app unexpected extra entitlement', appBundle, true, { ...appWithoutKag, 'aps-environment': 'production' }],
    ['widget unexpected extra entitlement', widgetBundle, false, { ...widgetWithoutKag, 'aps-environment': 'production' }],
    ['app missing associated-domains', appBundle, true, { 'application-identifier': `${team}.${appBundle}`, 'beta-reports-active': true, 'com.apple.developer.team-identifier': team, 'get-task-allow': false }],
    ['app extra associated-domain', appBundle, true, { ...appWithoutKag, 'com.apple.developer.associated-domains': [...associatedDomains, 'applinks:evil.example'] }],
    ['app wildcard associated-domains', appBundle, true, { ...appWithoutKag, 'com.apple.developer.associated-domains': ['*'] }],
    ['widget unexpected associated-domains', widgetBundle, false, { ...widgetWithoutKag, 'com.apple.developer.associated-domains': associatedDomains }],
    ['app get-task-allow true', appBundle, true, { ...appWithoutKag, 'get-task-allow': true }],
    ['widget get-task-allow true', widgetBundle, false, { ...widgetWithoutKag, 'get-task-allow': true }],
  ]) {
    const res = verify(bundle, isApp, payload);
    assert.equal(res.status, 1, `${label}: expected failure`);
    assert.match(res.stdout, /::error::.*expected either \{.*\} or \{.*"keychain-access-groups":\[/, label);
  }

  // Unreadable / non-JSON entitlements also fail closed.
  const badJson = verify(appBundle, true, 'not-json');
  assert.equal(badJson.status, 1);
  assert.match(badJson.stdout, /::error::xyz\.tinycloud\.home's entitlements are unreadable/);
});
