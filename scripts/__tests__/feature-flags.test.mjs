import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractComposeFlags,
  extractWranglerPreviewOnlyFlags,
  validateFeatureFlags,
} from '../check-feature-flags.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('repository feature-flags.json covers all compose and preview-only wrangler switches', () => {
  const registry = JSON.parse(readFileSync(join(repoRoot, 'docs/feature-flags.json'), 'utf8'));
  const composeFlags = [
    ...extractComposeFlags(readFileSync(join(repoRoot, 'docker-compose.phala.yml'), 'utf8')),
    ...extractComposeFlags(readFileSync(join(repoRoot, 'bots/docker-compose.phala.yml'), 'utf8')),
  ];
  const wranglerPreviewOnlyFlags = extractWranglerPreviewOnlyFlags(readFileSync(join(repoRoot, 'wrangler.toml'), 'utf8'));

  const result = validateFeatureFlags({
    registry,
    composeFlags: [...new Set(composeFlags)],
    wranglerPreviewOnlyFlags,
    today: '2026-12-17',
    failOnOverdue: false,
  });

  assert.deepEqual(result.errors, []);
  // VITE_ONE_ADD_APP is on in production too, so it is no longer preview-only.
  assert.equal(wranglerPreviewOnlyFlags.includes('VITE_ONE_ADD_APP'), false);
});

test('the private bots event watch switch requires a registry entry', () => {
  const name = 'BOTS_MCP_EVENTS_ENABLED';
  const registry = JSON.parse(readFileSync(join(repoRoot, 'docs/feature-flags.json'), 'utf8'));
  const composeFlags = extractComposeFlags(readFileSync(join(repoRoot, 'bots/docker-compose.phala.yml'), 'utf8'));
  registry.flags = registry.flags.filter(flag => flag.name !== name);

  const result = validateFeatureFlags({ registry, composeFlags, today: '2026-12-17' });

  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /Unregistered feature flag BOTS_MCP_EVENTS_ENABLED/);
});

test('validateFeatureFlags fails when a compose or preview-only wrangler switch is unregistered', () => {
  const registry = {
    schemaVersion: 1,
    flags: [],
  };

  const result = validateFeatureFlags({
    registry,
    composeFlags: ['NEW_DARK_FEATURE_ENABLED'],
    wranglerPreviewOnlyFlags: ['VITE_UNREGISTERED_PREVIEW_FLAG'],
    today: '2026-12-17',
  });

  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /NEW_DARK_FEATURE_ENABLED/);
  assert.match(result.errors[1], /VITE_UNREGISTERED_PREVIEW_FLAG/);
});

test('validateFeatureFlags requires owner, valid calendar date, and reason for dark flags', () => {
  const registry = {
    schemaVersion: 1,
    flags: [
      {
        name: 'BAD_FLAG_ENABLED',
        surface: 'docker-compose.phala.yml',
        prodState: 'off',
        owner: '',
        targetFlipDate: '2026-02-30',
        reason: '',
      },
    ],
  };

  const result = validateFeatureFlags({
    registry,
    composeFlags: ['BAD_FLAG_ENABLED'],
    today: '2026-12-17',
  });

  assert.equal(result.errors.length, 3);
  assert.match(result.errors[0], /owner/);
  assert.match(result.errors[1], /targetFlipDate/);
  assert.match(result.errors[2], /reason/);
});

test('validateFeatureFlags detects overdue dark flags when failOnOverdue is enabled and ignores live on flags', () => {
  const registry = {
    schemaVersion: 1,
    flags: [
      {
        name: 'LIVE_FEATURE_ENABLED',
        surface: 'docker-compose.phala.yml',
        prodState: 'on',
        owner: 'Clarissa',
        targetFlipDate: null,
        reason: 'Live.',
      },
      {
        name: 'STALE_DARK_ENABLED',
        surface: 'docker-compose.phala.yml',
        prodState: 'off',
        owner: 'Amos',
        targetFlipDate: '2026-12-20',
        reason: 'Waiting for rollout.',
      },
    ],
  };

  const beforeDue = validateFeatureFlags({
    registry,
    composeFlags: ['LIVE_FEATURE_ENABLED', 'STALE_DARK_ENABLED'],
    today: '2026-12-19',
    failOnOverdue: true,
  });
  assert.deepEqual(beforeDue.errors, []);
  assert.equal(beforeDue.overdue.length, 0);

  const onDue = validateFeatureFlags({
    registry,
    composeFlags: ['LIVE_FEATURE_ENABLED', 'STALE_DARK_ENABLED'],
    today: '2026-12-20',
    failOnOverdue: true,
  });
  assert.equal(onDue.overdue.length, 1);
  assert.equal(onDue.errors.length, 1);
  assert.match(onDue.errors[0], /STALE_DARK_ENABLED/);
});
