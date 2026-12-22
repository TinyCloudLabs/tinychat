#!/usr/bin/env node
/**
 * Check npm for newer same-major versions of pinned @tinycloud/* and @openkey/* packages
 * across root overrides/deps and declared workspaces, skipping patchedDependencies and major jumps.
 * A peer dependency declared at the pinned version moves with it.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const TARGET_PREFIXES = ['@tinycloud/', '@openkey/'];
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const WORKSPACE_SECTIONS = ['dependencies', 'devDependencies'];

/** The sections of a manifest that pin a package. Overrides count at the root only. */
const pinSections = (rel) => (rel === 'package.json' ? ['overrides', ...WORKSPACE_SECTIONS] : WORKSPACE_SECTIONS);

/**
 * The sections of `pkg` where `name` moves to `toVersion`: every older exact pin, and a peer dependency declared at
 * one of the versions the repo pins (`fromVersions`). A peer range, or a peer at any other version, stays as it is.
 */
function sectionsToBump(rel, pkg, { name, fromVersions, toVersion }) {
  return [...pinSections(rel), 'peerDependencies'].filter((section) => {
    const current = pkg[section]?.[name];
    if (typeof current !== 'string' || !parseSemver(current) || compareSemver(toVersion, current) <= 0) return false;
    return section !== 'peerDependencies' || fromVersions.includes(current.trim());
  });
}

export function isTargetPackage(name) {
  return TARGET_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  return {
    raw: version.trim(),
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemver(aStr, bStr) {
  const a = typeof aStr === 'string' ? parseSemver(aStr) : aStr;
  const b = typeof bStr === 'string' ? parseSemver(bStr) : bStr;
  if (!a || !b) throw new Error(`Invalid semver comparison: ${String(aStr)} vs ${String(bStr)}`);
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ap = a.prerelease[i];
    const bp = b.prerelease[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) {
      const diff = Number(ap) - Number(bp);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ap !== bp) {
      return ap > bp ? 1 : -1;
    }
  }
  return 0;
}

export function parsePatchedPackages(rootPkg) {
  const patched = new Set();
  const entries = Object.keys(rootPkg?.patchedDependencies ?? {});
  for (const spec of entries) {
    const atIndex = spec.lastIndexOf('@');
    if (atIndex > 0) {
      patched.add(spec.slice(0, atIndex));
    }
  }
  return patched;
}

export function discoverManifestPaths(rootDir) {
  const rootManifest = resolve(rootDir, 'package.json');
  const rootPkg = JSON.parse(readFileSync(rootManifest, 'utf8'));
  const relPaths = ['package.json'];
  for (const pattern of rootPkg.workspaces ?? []) {
    if (pattern.endsWith('/*') && !pattern.slice(0, -2).includes('*')) {
      const parent = pattern.slice(0, -2);
      const parentDir = join(rootDir, parent);
      if (!existsSync(parentDir)) continue;
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const rel = `${parent}/${entry.name}/package.json`;
        if (existsSync(join(rootDir, rel))) relPaths.push(rel);
      }
    } else if (!/[*?[{]/.test(pattern)) {
      const rel = `${pattern}/package.json`;
      if (existsSync(join(rootDir, rel))) relPaths.push(rel);
    }
  }
  return [...new Set(relPaths)].sort((a, b) => (a === 'package.json' ? -1 : b === 'package.json' ? 1 : a.localeCompare(b)));
}

export function selectCandidateVersion(currentVersion, distTags) {
  const current = parseSemver(currentVersion);
  if (!current || !distTags || typeof distTags !== 'object') {
    return { nextVersion: null, skippedMajor: null };
  }

  const isPrerelease = current.prerelease.length > 0;
  const tagCandidates = isPrerelease
    ? [distTags.beta, distTags.latest]
    : [distTags.latest];

  let bestSameMajor = null;
  let skippedMajor = null;

  for (const rawTag of tagCandidates) {
    const parsed = parseSemver(rawTag);
    if (!parsed) continue;
    if (parsed.major > current.major) {
      if (!skippedMajor || compareSemver(parsed, skippedMajor) > 0) {
        skippedMajor = parsed.raw;
      }
      continue;
    }
    if (parsed.major < current.major) continue;
    if (!isPrerelease && parsed.prerelease.length > 0) continue;
    if (compareSemver(parsed, current) > 0) {
      if (!bestSameMajor || compareSemver(parsed, bestSameMajor) > 0) {
        bestSameMajor = parsed.raw;
      }
    }
  }

  return {
    nextVersion: bestSameMajor,
    skippedMajor: bestSameMajor ? null : skippedMajor,
  };
}

export async function fetchNpmDistTags(packageName) {
  const url = `https://registry.npmjs.org/${packageName}`;
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) {
    throw new Error(`Failed to fetch npm metadata for ${packageName}: HTTP ${response.status}`);
  }
  const data = await response.json();
  return data['dist-tags'] ?? {};
}

export async function planSdkBumps(rootDir, { fetchDistTags = fetchNpmDistTags } = {}) {
  const manifestPaths = discoverManifestPaths(rootDir);
  const manifests = new Map();
  for (const rel of manifestPaths) {
    manifests.set(rel, JSON.parse(readFileSync(join(rootDir, rel), 'utf8')));
  }

  const rootPkg = manifests.get('package.json');
  const patchedPackages = parsePatchedPackages(rootPkg);
  const pinnedVersions = new Map();

  for (const [rel, pkg] of manifests.entries()) {
    for (const section of pinSections(rel)) {
      const deps = pkg[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const [name, version] of Object.entries(deps)) {
        if (!isTargetPackage(name)) continue;
        if (!parseSemver(version)) continue;
        if (!pinnedVersions.has(name)) pinnedVersions.set(name, new Set());
        pinnedVersions.get(name).add(version.trim());
      }
    }
  }

  const bumps = [];
  const skippedPatched = [];
  const skippedMajor = [];

  for (const name of [...pinnedVersions.keys()].sort()) {
    const versions = [...pinnedVersions.get(name)].sort(compareSemver);
    if (patchedPackages.has(name)) {
      skippedPatched.push({ name, currentVersions: versions });
      continue;
    }

    const distTags = await fetchDistTags(name);
    const currentMin = versions[0];
    const { nextVersion, skippedMajor: higherMajor } = selectCandidateVersion(currentMin, distTags);
    if (nextVersion) {
      const files = [];
      for (const [rel, pkg] of manifests.entries()) {
        for (const section of sectionsToBump(rel, pkg, { name, fromVersions: versions, toVersion: nextVersion })) {
          files.push(`${rel}#${section}`);
        }
      }
      if (files.length > 0) {
        bumps.push({ name, fromVersions: versions, toVersion: nextVersion, locations: files });
      }
    } else if (higherMajor) {
      skippedMajor.push({ name, fromVersions: versions, availableMajorVersion: higherMajor });
    }
  }

  return {
    checkedCount: pinnedVersions.size,
    bumps,
    skippedPatched,
    skippedMajor,
  };
}

export function formatChangeset(bumps) {
  const lines = bumps.map((b) => `- \`${b.name}\`: ${b.fromVersions.join(', ')} -> ${b.toVersion}`);
  return [
    '---',
    '"@tinychat/frontend": patch',
    '"@tinychat/backend": patch',
    '---',
    '',
    'Bump pinned TinyCloud and OpenKey SDK dependencies:',
    '',
    ...lines,
    '',
  ].join('\n');
}

export function formatPrBody(plan) {
  const lines = [
    '## Change',
    '',
    'Automated twice-weekly SDK bump from the Release Train (`sdk-bump.yml`).',
    '',
    '| Package | From | To |',
    '| --- | --- | --- |',
    ...plan.bumps.map((b) => `| \`${b.name}\` | \`${b.fromVersions.join(', ')}\` | **\`${b.toVersion}\`** |`),
    '',
  ];
  if (plan.skippedMajor.length > 0) {
    lines.push('### Skipped major bumps (requires explicit PR)', '');
    for (const s of plan.skippedMajor) {
      lines.push(`- \`${s.name}\`: \`${s.fromVersions.join(', ')}\` (available on npm: \`${s.availableMajorVersion}\`)`);
    }
    lines.push('');
  }
  if (plan.skippedPatched.length > 0) {
    lines.push('### Skipped patched dependencies', '');
    for (const s of plan.skippedPatched) {
      lines.push(`- \`${s.name}\`: \`${s.currentVersions.join(', ')}\` (\`patchedDependencies\`)`);
    }
    lines.push('');
  }
  lines.push(
    '## Verification',
    '',
    '- `node scripts/release/bump-sdks.mjs`',
    '- `bun install`',
    '- `bun run release:check`',
    '',
  );
  return lines.join('\n');
}

export function applySdkBumps(rootDir, plan, { dryRun = false, writeChangesetPath = null, writePrBodyPath = null } = {}) {
  if (dryRun || plan.bumps.length === 0) {
    return { updatedFiles: [], changesetWritten: null, prBodyWritten: null };
  }

  const manifestPaths = discoverManifestPaths(rootDir);
  const updatedFiles = [];

  for (const rel of manifestPaths) {
    const abs = join(rootDir, rel);
    const pkg = JSON.parse(readFileSync(abs, 'utf8'));
    let changed = false;

    for (const bump of plan.bumps) {
      for (const section of sectionsToBump(rel, pkg, bump)) {
        pkg[section][bump.name] = bump.toVersion;
        changed = true;
      }
    }

    if (changed) {
      writeFileSync(abs, `${JSON.stringify(pkg, null, 2)}\n`);
      updatedFiles.push(rel);
    }
  }

  let changesetWritten = null;
  if (writeChangesetPath && updatedFiles.length > 0) {
    const absChangeset = resolve(rootDir, writeChangesetPath);
    mkdirSync(dirname(absChangeset), { recursive: true });
    writeFileSync(absChangeset, formatChangeset(plan.bumps));
    changesetWritten = writeChangesetPath;
  }

  let prBodyWritten = null;
  if (writePrBodyPath && updatedFiles.length > 0) {
    const absBody = resolve(rootDir, writePrBodyPath);
    mkdirSync(dirname(absBody), { recursive: true });
    writeFileSync(absBody, formatPrBody(plan));
    prBodyWritten = writePrBodyPath;
  }

  return { updatedFiles, changesetWritten, prBodyWritten };
}

async function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'write-changeset': { type: 'string' },
      'write-pr-body': { type: 'string' },
    },
  });

  const rootDir = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const dryRun = Boolean(values['dry-run']);
  const plan = await planSdkBumps(rootDir);
  const applied = applySdkBumps(rootDir, plan, {
    dryRun,
    writeChangesetPath: values['write-changeset'] ?? null,
    writePrBodyPath: values['write-pr-body'] ?? null,
  });

  const output = {
    dryRun,
    ...plan,
    ...applied,
  };

  if (values.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`Checked ${output.checkedCount} TinyCloud/OpenKey SDK packages.`);
    for (const bump of output.bumps) {
      console.log(`  bump ${bump.name}: ${bump.fromVersions.join(', ')} -> ${bump.toVersion}`);
    }
    for (const skip of output.skippedMajor) {
      console.log(`  skip-major ${skip.name}: ${skip.fromVersions.join(', ')} (available ${skip.availableMajorVersion})`);
    }
    for (const skip of output.skippedPatched) {
      console.log(`  skip-patched ${skip.name}: ${skip.currentVersions.join(', ')}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
}
