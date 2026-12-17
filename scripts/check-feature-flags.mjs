#!/usr/bin/env node
/**
 * Enforce the No Dark Feature Flags rule:
 * every switch in compose/wrangler must be registered in docs/feature-flags.json,
 * and every dark, allow-listed, secret-managed, or retired flag must have an owner,
 * valid targetFlipDate (YYYY-MM-DD), and reason.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const COMPOSE_FLAG_RE = /^[ \t]*([A-Z0-9_]+_(?:ENABLED|TEST_ACCOUNTS)):/gm;
const DARK_STATES = new Set(['off', 'allowlist', 'secret_managed', 'retired']);
const OVERDUE_STATES = new Set(['off', 'allowlist', 'retired']);
const ALLOWED_STATES = new Set(['on', ...DARK_STATES]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function extractComposeFlags(text) {
  const names = new Set();
  for (const match of text.matchAll(COMPOSE_FLAG_RE)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

function parseTomlSectionVars(text, sectionHeader) {
  const result = {};
  let active = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      active = line === `[${sectionHeader}]`;
      continue;
    }
    if (!active) continue;
    const eq = /^([A-Za-z0-9_]+)\s*=\s*"([^"]*)"/.exec(line);
    if (eq) {
      result[eq[1]] = eq[2];
    }
  }
  return result;
}

export function extractWranglerPreviewOnlyFlags(text) {
  const previewVars = parseTomlSectionVars(text, 'vars');
  const prodVars = parseTomlSectionVars(text, 'env.production.vars');
  const darkFlags = new Set();

  for (const [key, value] of Object.entries(previewVars)) {
    if (!key.startsWith('VITE_')) continue;
    if (value === 'true' && prodVars[key] !== 'true') {
      darkFlags.add(key);
    }
  }

  for (const [key, value] of Object.entries(prodVars)) {
    if (!key.startsWith('VITE_')) continue;
    if (value === 'false') {
      darkFlags.add(key);
    }
  }

  return [...darkFlags].sort();
}

export function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month - 1
    && dt.getUTCDate() === day
  );
}

export function validateFeatureFlags({
  registry,
  composeFlags = [],
  wranglerPreviewOnlyFlags = [],
  today = new Date().toISOString().slice(0, 10),
  failOnOverdue = false,
}) {
  const errors = [];
  const overdue = [];

  if (!registry || typeof registry !== 'object' || registry.schemaVersion !== 1 || !Array.isArray(registry.flags)) {
    return {
      errors: ['docs/feature-flags.json must be an object with schemaVersion: 1 and a flags array.'],
      overdue: [],
    };
  }

  const byName = new Map();
  for (const entry of registry.flags) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.name.trim()) {
      errors.push('Every entry in docs/feature-flags.json must have a non-empty string name.');
      continue;
    }
    if (byName.has(entry.name)) {
      errors.push(`Duplicate feature flag entry in docs/feature-flags.json: ${entry.name}`);
      continue;
    }
    byName.set(entry.name, entry);

    if (!ALLOWED_STATES.has(entry.prodState)) {
      errors.push(`Flag ${entry.name} has invalid prodState ${JSON.stringify(entry.prodState)}.`);
      continue;
    }

    if (DARK_STATES.has(entry.prodState)) {
      if (typeof entry.owner !== 'string' || !entry.owner.trim()) {
        errors.push(`Dark flag ${entry.name} (${entry.prodState}) must name a non-empty owner.`);
      }
      if (!isValidIsoDate(entry.targetFlipDate)) {
        errors.push(`Dark flag ${entry.name} (${entry.prodState}) must set a valid targetFlipDate (YYYY-MM-DD).`);
      } else if (OVERDUE_STATES.has(entry.prodState) && entry.targetFlipDate <= today) {
        overdue.push({
          name: entry.name,
          prodState: entry.prodState,
          owner: entry.owner,
          targetFlipDate: entry.targetFlipDate,
          reason: entry.reason,
        });
      }
      if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
        errors.push(`Dark flag ${entry.name} (${entry.prodState}) must include a non-empty reason.`);
      }
    }
  }

  for (const { source, flags } of [
    { source: 'docker-compose', flags: composeFlags },
    { source: 'wrangler.toml', flags: wranglerPreviewOnlyFlags },
  ]) {
    for (const name of flags) {
      if (!byName.has(name)) {
        errors.push(
          `Unregistered feature flag ${name} found in ${source}: ship ON by default, or register owner + targetFlipDate in docs/feature-flags.json.`,
        );
      }
    }
  }

  if (failOnOverdue) {
    for (const item of overdue) {
      errors.push(
        `Dark flag ${item.name} (${item.prodState}, owner: ${item.owner}) reached targetFlipDate ${item.targetFlipDate} (today ${today}).`,
      );
    }
  }

  return { errors, overdue };
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      'check-overdue': { type: 'boolean', default: false },
      today: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const rootDir = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const registry = JSON.parse(readFileSync(join(rootDir, 'docs/feature-flags.json'), 'utf8'));
  const composeFlags = [
    ...extractComposeFlags(readFileSync(join(rootDir, 'docker-compose.phala.yml'), 'utf8')),
    ...extractComposeFlags(readFileSync(join(rootDir, 'bots/docker-compose.phala.yml'), 'utf8')),
  ];
  const wranglerPreviewOnlyFlags = extractWranglerPreviewOnlyFlags(readFileSync(join(rootDir, 'wrangler.toml'), 'utf8'));
  const today = values.today ?? new Date().toISOString().slice(0, 10);
  const failOnOverdue = Boolean(values['check-overdue']);

  const result = validateFeatureFlags({
    registry,
    composeFlags: [...new Set(composeFlags)].sort(),
    wranglerPreviewOnlyFlags,
    today,
    failOnOverdue,
  });

  const summary = {
    today,
    failOnOverdue,
    registeredCount: registry.flags?.length ?? 0,
    darkCount: (registry.flags ?? []).filter((f) => DARK_STATES.has(f.prodState)).length,
    overdueCount: result.overdue.length,
    overdue: result.overdue,
    errors: result.errors,
  };

  if (values.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `Checked ${summary.registeredCount} registered flags (${summary.darkCount} dark/staged, ${summary.overdueCount} due/overdue as of ${today}).`,
    );
    for (const err of result.errors) {
      console.error(`error: ${err}`);
    }
  }

  if (result.errors.length > 0) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
