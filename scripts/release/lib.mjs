/** Shared release definitions. Every workspace package other than the release units is private and ignored by Changesets. */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const UNITS = [
  { name: 'exo-desktop', dir: 'desktop' },
  { name: '@tinychat/frontend', dir: 'frontend' },
  { name: '@tinychat/backend', dir: 'backend' },
];
export const BACKEND = '@tinychat/backend';
export const FRONTEND = '@tinychat/frontend';
// One product version for web and desktop (and future mobile): a Changesets `fixed` group.
export const FIXED = ['@tinychat/frontend', 'exo-desktop'];

export const DESKTOP = {
  packageJson: 'desktop/package.json',
  tauriConf: 'desktop/src-tauri/tauri.conf.json',
  cargoToml: 'desktop/src-tauri/Cargo.toml',
  cargoLock: 'desktop/src-tauri/Cargo.lock',
  crate: 'exo-desktop',
};

// tauri.conf.json's productName names the app bundle ("<name>.app"), the DMG volume and, with spaces as hyphens,
// the release assets ("<Name-With-Hyphens>_<version>_aarch64.dmg"). Words of letters and digits only, so it is safe
// in paths and asset names.
export const DESKTOP_PRODUCT_NAME = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/;

/** productName and identifier from a tauri.conf.json text; assetName is productName with spaces as hyphens. */
export function desktopProduct(confText) {
  const { productName, identifier } = JSON.parse(confText);
  if (typeof productName !== 'string' || !DESKTOP_PRODUCT_NAME.test(productName)) {
    throw new Error(`${DESKTOP.tauriConf} productName must be words of letters and digits, got ${JSON.stringify(productName)}`);
  }
  if (typeof identifier !== 'string' || !/^[a-z0-9]+(?:\.[a-z0-9-]+)+$/.test(identifier)) {
    throw new Error(`${DESKTOP.tauriConf} identifier must be a reverse-DNS bundle id, got ${JSON.stringify(identifier)}`);
  }
  return { productName, identifier, assetName: productName.replaceAll(' ', '-') };
}

// Stable X.Y.Z, or X.Y.Z-beta.N while main is in Changesets pre mode (tag "beta").
export const VERSION = /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
export const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
export const PRE_TAG = 'beta';
export const BRANCH_STABLE = 'release/stable';
// Cloudflare Pages builds this branch as production (tinycloud.chat); only deploy-production.yml advances it.
export const BRANCH_PRODUCTION = 'production';
export const PRODUCTION_WORKFLOW = 'deploy-production.yml';
export const DESKTOP_RELEASE_WORKFLOW = 'desktop-release.yml';
export const IOS_TESTFLIGHT_WORKFLOW = 'ios-testflight.yml';
export const ANDROID_RELEASE_WORKFLOW = 'mobile-release-android.yml';
export const STABLE_SCOPE_FRONTEND_DESKTOP = 'frontend-desktop';

/** Split a `<name>@<version>` tag; names may be scoped (`@tinychat/backend@0.1.1`). */
export function parseTag(tag) {
  const at = tag.lastIndexOf('@');
  if (at <= 0 || at === tag.length - 1) throw new Error(`Not a <name>@<version> tag: ${JSON.stringify(tag)}`);
  return { name: tag.slice(0, at), version: tag.slice(at + 1) };
}

/**
 * The workflows the Release job starts for the tags one run created (tags pushed with GITHUB_TOKEN trigger
 * nothing; workflow_dispatch is the one event that token may start). Returns [{ workflow, ref, inputs, tags }].
 *  - every new exo-desktop tag of a "stable" run: one desktop release build, dispatched on main with the tag as an
 *    input (a published Release);
 *  - channel "beta": no desktop build. Beta desktop releases are manual: a release coordinator runs
 *    `gh workflow run desktop-release.yml --ref main -f tag=exo-desktop@X.Y.Z-beta.N`;
 *  - channel "stable": one production deploy on the stable version commit, backend first, then web, for the units
 *    that got a new stable tag;
 *  - channel "beta": no production deploy. Betas never deploy web or backend;
 *  - channel "stable" with a new stable @tinychat/frontend tag: one TestFlight upload (ios-testflight.yml, mode
 *    upload) and one Play internal testing release (mobile-release-android.yml), both dispatched on main with that
 *    tag as an input; each workflow builds the commit the tag points at. A backend-only stable run starts neither;
 *  - channel "beta": no mobile release. Beta mobile builds are manual:
 *    `gh workflow run ios-testflight.yml --ref main -f tag=@tinychat/frontend@X.Y.Z-beta.N` (likewise
 *    mobile-release-android.yml);
 *  - channel "none" (the 0.1.0 baseline tags of the first run): nothing.
 */
export function planDispatches({ channel, tags }) {
  if (!['beta', 'stable', 'none'].includes(channel)) throw new Error(`Unknown release channel ${JSON.stringify(channel)}`);
  const parsed = tags.map(tag => ({ tag, ...parseTag(tag) }));
  const dispatches = [];
  if (channel === 'stable') {
    // Always run from main (trusted workflow code); the tag is an input the workflow validates.
    for (const { tag } of parsed.filter(tag => tag.name === DESKTOP.crate && STABLE_VERSION.test(tag.version))) {
      dispatches.push({ workflow: DESKTOP_RELEASE_WORKFLOW, ref: 'main', inputs: { tag }, tags: [tag] });
    }
  }
  if (channel === 'stable') {
    const stable = name => parsed.find(tag => tag.name === name && STABLE_VERSION.test(tag.version));
    const backend = stable(BACKEND);
    const web = stable(FRONTEND);
    if (backend || web) {
      dispatches.push({
        workflow: PRODUCTION_WORKFLOW,
        // Always from main (trusted workflow code); the tag selects the commit. Every stable tag of a run sits on the
        // same stable version commit; dispatch.mjs verifies that.
        ref: 'main',
        inputs: { tag: (backend ?? web).tag, backend: String(Boolean(backend)), web: String(Boolean(web)) },
        tags: [backend, web].filter(Boolean).map(({ tag }) => tag),
      });
    }
    if (web) {
      // TestFlight and Play internal testing for the stable product version, from main, on the web tag's commit.
      dispatches.push({ workflow: IOS_TESTFLIGHT_WORKFLOW, ref: 'main', inputs: { mode: 'upload', tag: web.tag }, tags: [web.tag] });
      dispatches.push({ workflow: ANDROID_RELEASE_WORKFLOW, ref: 'main', inputs: { tag: web.tag }, tags: [web.tag] });
    }
  }
  return dispatches;
}

const PAGES_CHECK = 'Cloudflare Pages';
const PAGES_APP = 'cloudflare-workers-and-pages';

/**
 * Classify the Cloudflare Pages check runs GitHub lists for a production-branch commit:
 *  - waiting: no completed noncancelled run, or a failed latest completion has a newer unfinished attempt;
 *  - failed: the newest completed noncancelled run failed, or creation IDs cannot be ordered safely;
 *  - preview: the newest completed run succeeded as a preview (its summary has a "Branch Preview URL");
 *  - production: the newest completed run succeeded as production; `deploymentUrl` is its unique URL.
 * Creation order is the check-run ID, never completion time. Superseded nonsuccesses are returned for stderr logging.
 */
export function classifyPagesCheckRuns(checkRuns, commit) {
  const runs = checkRuns.filter(run => run.name === PAGES_CHECK && run.app?.slug === PAGES_APP && run.head_sha === commit && run.conclusion !== 'cancelled');
  const ids = new Set();
  for (const run of runs) {
    if (!Number.isSafeInteger(run.id) || run.id <= 0) {
      return { state: 'failed', reason: 'invalid or missing check-run ID; cannot determine newest attempt', detailsUrl: run.details_url };
    }
    if (ids.has(run.id)) {
      return { state: 'failed', reason: `duplicate check-run ID ${run.id}; cannot determine newest attempt`, detailsUrl: run.details_url };
    }
    ids.add(run.id);
  }
  runs.sort((a, b) => b.id - a.id);
  const completed = runs.filter(run => run.status === 'completed');
  const latest = completed[0];
  if (!latest) return { state: 'waiting' };
  const supersededFailures = completed
    .filter(run => run.id < runs[0].id && run.conclusion !== 'success')
    .map(({ id, conclusion }) => ({ id, conclusion }));
  const history = supersededFailures.length ? { supersededFailures } : {};
  if (latest.conclusion !== 'success') {
    if (runs.some(run => run.id > latest.id && run.status !== 'completed')) return { state: 'waiting', ...history };
    return { state: 'failed', reason: `${latest.conclusion}: ${latest.output?.title ?? ''}`.trim(), detailsUrl: latest.details_url, ...history };
  }
  const summary = latest.output?.summary ?? '';
  if (/Branch Preview URL/.test(summary)) return { state: 'preview', detailsUrl: latest.details_url, ...history };
  const deploymentUrl = /Preview URL:[\s\S]*?href='(https:\/\/[^']+)'/.exec(summary)?.[1];
  if (!deploymentUrl) return { state: 'failed', reason: 'no deployment URL in the Cloudflare Pages check run', detailsUrl: latest.details_url, ...history };
  return { state: 'production', deploymentUrl, detailsUrl: latest.details_url, ...history };
}

/**
 * Whether `https://<host>/version.json` names `commit`: the build every web host must serve after a deploy
 * (frontend/vite.config.ts writes it). Never throws: a host that is down, answers HTML (a different Pages project) or
 * names another commit is reported as not serving it, with what it served.
 *
 * With `options.productionHost` the redirect is NOT followed: a host that answers a 301, 302, 307 or 308 whose
 * Location is `https://<productionHost>/…` is also accepted, as `{ ok: true, redirectedTo: <productionHost> }`. That
 * host hands visitors to the production site (tinycloud.chat does, except for held visitors), and the production
 * site is verified separately. Following the redirect would report the production site's commit as this host's.
 * Any other redirect is not ok and says where it went.
 */
export async function hostServesCommit(host, commit, fetchImpl = globalThis.fetch, options = {}) {
  try {
    const url = new URL(`https://${host}/version.json`);
    url.searchParams.set('deploy', commit);
    const { productionHost } = options;
    const response = await fetchImpl(url, { headers: { 'cache-control': 'no-cache' }, ...(productionHost ? { redirect: 'manual' } : {}) });
    if (productionHost && [301, 302, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      let target;
      try { target = location ? new URL(location, url) : undefined; } catch { target = undefined; }
      if (target?.protocol === 'https:' && target.host === productionHost) return { ok: true, served: `a ${response.status} redirect to ${productionHost}`, redirectedTo: productionHost };
      return { ok: false, served: `a ${response.status} redirect to ${target ? target.host : 'no valid Location'}, not ${productionHost}` };
    }
    if (!response.ok) return { ok: false, served: `HTTP ${response.status}` };
    const type = response.headers.get('content-type') ?? '';
    if (!/json/i.test(type)) return { ok: false, served: `a ${type.split(';')[0] || 'non-JSON'} response, not version.json` };
    const served = (await response.json())?.commit ?? null;
    return { ok: served === commit, served: served ?? 'no commit' };
  } catch (error) {
    return { ok: false, served: `no answer (${error instanceof Error ? error.message : 'error'})` };
  }
}

/**
 * One sentence for the deploy log when `hostServesCommit` says a host is not serving the commit: what the host did, and
 * what that usually means. `served` is the `served` field it returned. Only wording; it decides nothing.
 */
export function explainUnservedHost(host, served, commit) {
  if (/^no answer/.test(served)) {
    return `${host} did not answer (${served.slice('no answer ('.length, -1)}): the domain does not resolve or refuses the connection, so it is probably not attached to the Cloudflare Pages project`;
  }
  if (/^HTTP 404\b|response, not version\.json$/.test(served)) {
    return `${host} answers but has no version.json from this build (${served}): the domain is not bound to the Cloudflare Pages project that built ${commit}, or it is bound to a different project`;
  }
  if (/^a \d+ redirect to /.test(served)) return `${host} answered ${served}: it sends visitors somewhere other than the production site`;
  if (/^HTTP \d+$/.test(served)) return `${host} answered ${served} for version.json: it is up but not serving this build (a Pages or edge error)`;
  if (served === 'no commit') return `${host} serves a version.json without a commit: it is an older build or another project`;
  return `${host} serves ${served}, not ${commit}: an older build, so the domain is on another Cloudflare Pages project or its deploy has not propagated`;
}

/**
 * The text of `url` (cache-busted with the commit). A page that is not up yet (Cloudflare Pages promotes a deployment
 * before its unique URL answers, so the first request can be a 404 or a connection error) is asked again every
 * `intervalMs`, up to `attempts` times in all. Throws the last error when it never answers ok.
 */
export async function fetchTextWhenReady(url, commit, { fetchImpl = globalThis.fetch, attempts = 20, intervalMs = 15_000, sleepImpl = ms => new Promise(done => setTimeout(done, ms)), onRetry = () => {} } = {}) {
  const bust = new URL(url);
  bust.searchParams.set('deploy', commit);
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(bust, { headers: { 'cache-control': 'no-cache' } });
      if (response.ok) return await response.text();
      last = new Error(`GET ${bust} -> ${response.status}`);
    } catch (error) {
      last = error instanceof Error ? error : new Error(String(error));
    }
    if (attempt < attempts) {
      onRetry(last, attempt);
      await sleepImpl(intervalMs);
    }
  }
  throw last;
}

export const readJson = (root, rel) => JSON.parse(readFileSync(join(root, rel), 'utf8'));

export function readPreState(root) {
  const path = join(root, '.changeset/pre.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

const RELEASE_LINE = /^(["']?)([^"'\s:]+)\1\s*:\s*(major|minor|patch|none)$/;

export function parseChangeset(text) {
  const match = /^---\r?\n([\s\S]*?)^---\s*$/m.exec(text);
  if (!match || match.index !== 0) throw new Error('missing --- frontmatter');
  return match[1].split(/\r?\n/).filter(line => line.trim()).map(line => {
    const release = RELEASE_LINE.exec(line.trim());
    if (!release) throw new Error(`unparseable release line ${JSON.stringify(line)}`);
    return { name: release[2], type: release[3] };
  });
}

const isChangesetFile = name => name.endsWith('.md') && name !== 'README.md';

/**
 * Pending changesets. Changesets v3 moves the ones a beta already released into .changeset/pre/ ("admitted");
 * new ones sit in .changeset/. A file that fails to parse is returned with `error` instead of `releases`.
 */
export function readChangesets(root) {
  const list = (rel, admitted) => existsSync(join(root, rel))
    ? readdirSync(join(root, rel)).filter(isChangesetFile).sort().map(name => ({ file: `${rel}/${name}`, admitted }))
    : [];
  return [...list('.changeset', false), ...list('.changeset/pre', true)].map(changeset => {
    try {
      return { ...changeset, releases: parseChangeset(readFileSync(join(root, changeset.file), 'utf8')) };
    } catch (error) {
      return { ...changeset, error: error.message };
    }
  });
}

// The Release stable PR records the plan it was reviewed with here; the stable release deletes it.
export const STABLE_PLAN = '.changeset/release-stable.json';

/** Temporarily add packages to Changesets' ignore list for one synchronous CLI operation. */
export function withIgnoredPackages(root, packages, operation) {
  const configPath = join(root, '.changeset/config.json');
  const original = readFileSync(configPath, 'utf8');
  const config = JSON.parse(original);
  const ignore = config.ignore ?? [];
  const additions = packages.filter(name => !ignore.includes(name));
  if (additions.length === 0) return operation();

  writeFileSync(configPath, `${JSON.stringify({ ...config, ignore: [...ignore, ...additions] }, null, 2)}\n`);
  try {
    return operation();
  } finally {
    writeFileSync(configPath, original);
  }
}

/**
 * What a stable release ships right now: every unit on a beta graduates to its X.Y.Z, carrying the changesets that
 * betas already released (.changeset/pre/). Fresh changesets never go straight to stable (check.mjs refuses them).
 */
export function stablePlan(root, scope) {
  const betaVersions = {};
  const prereleaseVersions = {};
  for (const unit of UNITS) {
    const version = readJson(root, `${unit.dir}/package.json`).version ?? '';
    const beta = /^(\d+\.\d+\.\d+)-beta\.\d+$/.exec(version);
    if (beta) {
      betaVersions[unit.name] = beta[1];
      prereleaseVersions[unit.name] = version;
    }
  }

  if (scope === undefined) {
    return { versions: betaVersions, changesets: readChangesets(root).filter(changeset => changeset.admitted).map(changeset => changeset.file) };
  }
  if (scope !== STABLE_SCOPE_FRONTEND_DESKTOP) throw new Error(`Unknown stable release scope ${JSON.stringify(scope)}`);

  const selectedUnits = new Set(FIXED);
  const versions = Object.fromEntries(Object.entries(betaVersions).filter(([name]) => selectedUnits.has(name)));
  if (FIXED.some(name => !Object.hasOwn(versions, name))) {
    throw new Error(`Stable scope ${scope} requires beta versions for ${FIXED.join(' and ')}`);
  }
  const pendingVersions = Object.fromEntries(Object.entries(prereleaseVersions).filter(([name]) => !selectedUnits.has(name)));
  const changesets = readChangesets(root).filter(changeset => changeset.admitted);
  const selectedChangesets = [];
  const pendingChangesets = [];
  for (const changeset of changesets) {
    const releasedUnits = (changeset.releases ?? []).filter(({ type }) => type !== 'none').map(({ name }) => name);
    const selected = releasedUnits.some(name => selectedUnits.has(name));
    const pending = releasedUnits.some(name => !selectedUnits.has(name));
    if (selected && pending) throw new Error(`Stable scope ${scope} cannot split admitted changeset ${changeset.file}`);
    if (selected) selectedChangesets.push(changeset.file);
    else if (pending) pendingChangesets.push(changeset.file);
  }
  return {
    scope,
    versions,
    changesets: selectedChangesets,
    pending: { versions: pendingVersions, changesets: pendingChangesets },
  };
}

const canonicalPlan = plan => {
  const result = {
    versions: Object.entries(plan.versions).sort(),
    changesets: [...plan.changesets].sort(),
  };
  if (plan.scope !== undefined) {
    result.scope = plan.scope;
    result.pending = {
      versions: Object.entries(plan.pending.versions).sort(),
      changesets: [...plan.pending.changesets].sort(),
    };
  }
  return JSON.stringify(result);
};
export const samePlan = (a, b) => canonicalPlan(a) === canonicalPlan(b);

// `version = "..."` inside the [package] table of Cargo.toml.
const cargoTomlVersion = /^(\[package\]\n(?:(?!\[)[^\n]*\n)*?version = ")([^"\n]*)(")/m;

// The `[[package]] name = "<crate>" version = "..."` entry in Cargo.lock.
const cargoLockVersion = crate => new RegExp(`^(\\[\\[package\\]\\]\\nname = "${crate}"\\nversion = ")([^"\\n]*)(")`, 'gm');

function single(text, regex, what) {
  const matches = [...text.matchAll(new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`))];
  if (matches.length !== 1) throw new Error(`Expected exactly one ${what}, found ${matches.length}`);
  return matches[0][2];
}

export const readCargoTomlVersion = text => single(text, cargoTomlVersion, '[package] version in Cargo.toml');
export const readCargoLockVersion = text => single(text, cargoLockVersion(DESKTOP.crate), `${DESKTOP.crate} entry in Cargo.lock`);

export function setCargoTomlVersion(text, version) {
  readCargoTomlVersion(text);
  return text.replace(cargoTomlVersion, `$1${version}$3`);
}

export function setCargoLockVersion(text, version) {
  readCargoLockVersion(text);
  return text.replace(cargoLockVersion(DESKTOP.crate), `$1${version}$3`);
}

export function run(root, command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', env: process.env });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${result.stdout}${result.stderr}`);
  }
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export const git = (root, args, options) => run(root, 'git', args, options);

// The Changesets CLI installed in `root` (never a globally installed or downloaded one).
export function changeset(root, args) {
  const bin = createRequire(join(root, 'package.json')).resolve('@changesets/cli/bin.js');
  return run(root, process.execPath, [bin, ...args]);
}

export function setOutput(name, value) {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/**
 * Apple's Info.plist versions for an Exo semver (desktop/package.json). CFBundleShortVersionString must be numeric
 * X.Y.Z, so a beta X.Y.Z-beta.N uses the X.Y.Z it leads to. CFBundleVersion is one integer XYYZZSSS
 * (X, two-digit Y, two-digit Z, three-digit stage), where the stage is N for beta.N and 999 for stable. It increases
 * with every beta and stable release (0.2.0-beta.3 -> 200003 < 0.2.0 -> 200999 < 0.2.1-beta.0 -> 201000) and stays
 * below 2^31. The semver itself stays in the app (tauri's version), the tag, the DMG name and the release title.
 */
export function desktopBundleVersions(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(version ?? '');
  if (!match) throw new Error(`Exo version must be X.Y.Z or X.Y.Z-beta.N, got ${JSON.stringify(version)}`);
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  const beta = match[4] === undefined ? undefined : Number(match[4]);
  if (major > 213 || minor > 99 || patch > 99 || beta > 998) {
    throw new Error(`${version} does not fit the CFBundleVersion scheme XYYZZSSS (X <= 213, Y and Z <= 99, beta <= 998): extend desktopBundleVersions`);
  }
  return {
    shortVersion: `${major}.${minor}.${patch}`,
    bundleVersion: String(((major * 100 + minor) * 100 + patch) * 1000 + (beta ?? 999)),
    prerelease: beta !== undefined,
  };
}

/** The body of the `## <version>` section of a Changesets CHANGELOG.md, or '' when absent or "No changes". */
export function changelogSection(text, version) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === `## ${version}`);
  if (start === -1) return '';
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const body = lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim();
  return body === 'No changes in this release.' ? '' : body;
}
