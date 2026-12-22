import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applySdkBumps,
  discoverManifestPaths,
  formatPrBody,
  parsePatchedPackages,
  planSdkBumps,
  selectCandidateVersion,
} from '../release/bump-sdks.mjs';

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'bump-sdks-'));

  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'root-test',
    private: true,
    workspaces: ['packages/*', 'frontend', 'backend'],
    overrides: {
      '@tinycloud/sdk-core': '3.23.0',
      '@tinycloud/web-sdk-wasm': '1.8.0',
    },
    patchedDependencies: {
      '@openkey/sdk-capacitor@0.2.0-beta.2': 'patches/@openkey%2Fsdk-capacitor@0.2.0-beta.2.patch',
    },
  }, null, 2));

  mkdirSync(join(dir, 'packages/client'), { recursive: true });
  writeFileSync(join(dir, 'packages/client/package.json'), JSON.stringify({
    name: '@tinyboilerplate/client',
    private: true,
    dependencies: { '@tinycloud/sdk-core': '3.23.0' },
  }, null, 2));

  mkdirSync(join(dir, 'frontend/public/agents/demo/0.1.0'), { recursive: true });
  writeFileSync(join(dir, 'frontend/package.json'), JSON.stringify({
    name: '@tinychat/frontend',
    private: true,
    dependencies: {
      '@tinycloud/sdk-core': '3.23.0',
      '@openkey/sdk': '0.13.0-beta.5',
      '@openkey/sdk-capacitor': '0.2.0-beta.2',
    },
    devDependencies: {
      '@tinycloud/web-sdk-wasm': '1.8.0',
    },
  }, null, 2));
  // Bundled static agent manifest outside workspace list must never be discovered or touched
  writeFileSync(join(dir, 'frontend/public/agents/demo/0.1.0/package.json'), JSON.stringify({
    name: 'bundled-agent',
    dependencies: { '@tinycloud/sdk-core': '3.23.0' },
  }, null, 2));

  mkdirSync(join(dir, 'backend'), { recursive: true });
  writeFileSync(join(dir, 'backend/package.json'), JSON.stringify({
    name: '@tinychat/backend',
    private: true,
    dependencies: { '@tinycloud/sdk-core': '3.23.0' },
  }, null, 2));

  return dir;
}

test('discoverManifestPaths skips bundled public agent manifests', () => {
  const dir = makeTempRepo();
  const paths = discoverManifestPaths(dir);
  assert.deepEqual(paths, [
    'package.json',
    'backend/package.json',
    'frontend/package.json',
    'packages/client/package.json',
  ]);
});

test('parsePatchedPackages extracts package names from patchedDependencies', () => {
  const patched = parsePatchedPackages({
    patchedDependencies: {
      '@openkey/sdk-capacitor@0.2.0-beta.2': 'patches/foo.patch',
    },
  });
  assert.equal(patched.has('@openkey/sdk-capacitor'), true);
});

test('selectCandidateVersion tracks beta vs latest and blocks major jumps', () => {
  assert.deepEqual(selectCandidateVersion('3.23.0', { latest: '3.30.0', beta: '4.0.0-beta.1' }), {
    nextVersion: '3.30.0',
    skippedMajor: null,
  });
  assert.deepEqual(selectCandidateVersion('0.13.0-beta.5', { latest: '0.12.0', beta: '0.13.0-beta.10' }), {
    nextVersion: '0.13.0-beta.10',
    skippedMajor: null,
  });
  assert.deepEqual(selectCandidateVersion('1.8.0', { latest: '2.0.1' }), {
    nextVersion: null,
    skippedMajor: '2.0.1',
  });
});

test('planSdkBumps and applySdkBumps update overrides and workspaces in lockstep while guarding patched and major deps', async () => {
  const dir = makeTempRepo();
  const tags = {
    '@tinycloud/sdk-core': { latest: '3.30.0' },
    '@tinycloud/web-sdk-wasm': { latest: '2.0.1' },
    '@openkey/sdk': { latest: '0.12.9', beta: '0.13.0-beta.10' },
    '@openkey/sdk-capacitor': { latest: '0.3.0', beta: '0.2.0-beta.9' },
  };

  const plan = await planSdkBumps(dir, { fetchDistTags: async (name) => tags[name] ?? {} });
  assert.deepEqual(plan.bumps.map((b) => [b.name, b.toVersion]), [
    ['@openkey/sdk', '0.13.0-beta.10'],
    ['@tinycloud/sdk-core', '3.30.0'],
  ]);
  assert.deepEqual(plan.skippedPatched.map((s) => s.name), ['@openkey/sdk-capacitor']);
  assert.deepEqual(plan.skippedMajor.map((s) => s.name), ['@tinycloud/web-sdk-wasm']);

  const dry = applySdkBumps(dir, plan, { dryRun: true, writeChangesetPath: '.changeset/sdk-bump-train.md' });
  assert.deepEqual(dry.updatedFiles, []);
  assert.equal(existsSync(join(dir, '.changeset/sdk-bump-train.md')), false);

  const applied = applySdkBumps(dir, plan, {
    dryRun: false,
    writeChangesetPath: '.changeset/sdk-bump-train.md',
    writePrBodyPath: 'pr-body.md',
  });
  assert.equal(applied.changesetWritten, '.changeset/sdk-bump-train.md');
  assert.equal(applied.prBodyWritten, 'pr-body.md');

  const root = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const frontend = JSON.parse(readFileSync(join(dir, 'frontend/package.json'), 'utf8'));
  const bundled = JSON.parse(readFileSync(join(dir, 'frontend/public/agents/demo/0.1.0/package.json'), 'utf8'));

  assert.equal(root.overrides['@tinycloud/sdk-core'], '3.30.0');
  assert.equal(root.overrides['@tinycloud/web-sdk-wasm'], '1.8.0');
  assert.equal(frontend.dependencies['@openkey/sdk'], '0.13.0-beta.10');
  assert.equal(frontend.dependencies['@openkey/sdk-capacitor'], '0.2.0-beta.2');
  assert.equal(bundled.dependencies['@tinycloud/sdk-core'], '3.23.0');

  const cs = readFileSync(join(dir, '.changeset/sdk-bump-train.md'), 'utf8');
  assert.match(cs, /"@tinychat\/frontend": patch/);
  assert.match(cs, /"@tinychat\/backend": patch/);

  const body = formatPrBody(plan);
  assert.match(body, /@tinycloud\/sdk-core/);
  assert.match(body, /Skipped major bumps/);
  assert.match(body, /@tinycloud\/web-sdk-wasm/);
  assert.match(body, /Skipped patched dependencies/);
  assert.match(body, /@openkey\/sdk-capacitor/);
});

const writePkg = (dir, rel, pkg) => writeFileSync(join(dir, rel), JSON.stringify(pkg, null, 2));
const readPkg = (dir, rel) => JSON.parse(readFileSync(join(dir, rel), 'utf8'));
const PEER_TAGS = {
  '@openkey/sdk': { latest: '0.12.9', beta: '0.13.0-beta.10' },
  '@openkey/sdk-capacitor': { latest: '0.3.0', beta: '0.2.0-beta.9' },
  '@tinycloud/sdk-core': { latest: '3.30.0' },
  '@tinycloud/web-sdk-wasm': { latest: '2.0.1' },
};

async function bumpClientPeers(peerDependencies, devDependencies = {}) {
  const dir = makeTempRepo();
  const rel = 'packages/client/package.json';
  writePkg(dir, rel, { ...readPkg(dir, rel), peerDependencies, devDependencies });
  const asked = [];
  const plan = await planSdkBumps(dir, { fetchDistTags: async (name) => { asked.push(name); return PEER_TAGS[name] ?? {}; } });
  applySdkBumps(dir, plan);
  return { plan, asked, client: readPkg(dir, rel) };
}

test('a peer declared at the pinned version moves with the pin', async () => {
  const { plan, client } = await bumpClientPeers(
    { '@openkey/sdk': '0.13.0-beta.5', '@tinycloud/sdk-core': '3.23.0' },
    { '@openkey/sdk': '0.13.0-beta.5' },
  );
  assert.deepEqual(client.peerDependencies, { '@openkey/sdk': '0.13.0-beta.10', '@tinycloud/sdk-core': '3.30.0' });
  assert.deepEqual(client.devDependencies, { '@openkey/sdk': '0.13.0-beta.10' });
  assert.deepEqual(plan.bumps.find((b) => b.name === '@openkey/sdk').locations, [
    'frontend/package.json#dependencies',
    'packages/client/package.json#devDependencies',
    'packages/client/package.json#peerDependencies',
  ]);
});

test('peer ranges, peers at another version and unrelated peers keep their text', async () => {
  for (const peers of [
    { '@tinycloud/sdk-core': '^3.23.0' },
    { '@tinycloud/sdk-core': '>=3.20.0 <4' },
    { '@tinycloud/sdk-core': '*' },
    { '@tinycloud/sdk-core': '3.20.0' },
    { react: '18.0.0' },
  ]) {
    const { plan, client } = await bumpClientPeers(peers);
    assert.deepEqual(client.peerDependencies, peers);
    assert.equal(client.dependencies['@tinycloud/sdk-core'], '3.30.0');
    assert.equal(plan.bumps.flatMap((b) => b.locations).some((l) => l.endsWith('#peerDependencies')), false);
  }
});

test('peers of patched and major-jump packages stay with their pins', async () => {
  const peers = { '@openkey/sdk-capacitor': '0.2.0-beta.2', '@tinycloud/web-sdk-wasm': '1.8.0' };
  const { plan, client } = await bumpClientPeers(peers);
  assert.deepEqual(client.peerDependencies, peers);
  assert.deepEqual(plan.skippedPatched.map((s) => s.name), ['@openkey/sdk-capacitor']);
  assert.deepEqual(plan.skippedMajor.map((s) => s.name), ['@tinycloud/web-sdk-wasm']);
});

test('a package that is only a peer is neither looked up nor bumped', async () => {
  const { asked, client } = await bumpClientPeers({ '@tinycloud/replica': '0.6.1' });
  assert.equal(asked.includes('@tinycloud/replica'), false);
  assert.deepEqual(client.peerDependencies, { '@tinycloud/replica': '0.6.1' });
});
