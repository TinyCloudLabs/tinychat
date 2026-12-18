#!/usr/bin/env node
// Read-only. A Pages deploy has two parents, including the previous deployment even on a rollback.
// Only its verified source tree counts. A successful bots job still needs a runtime smoke test.
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { hostServesCommit } from './lib.mjs';

const repo = 'TinyCloudLabs/tinychat';
const hosts = ['tinycloud.one', 'tinycloud.chat', 'home.tinycloud.xyz'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const request = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
const api = path => JSON.parse(execFileSync('gh', ['api', 'repos/' + repo + '/' + path], {
  encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024,
}));

export function pagesSource(deploy, source) {
  if (!sha(deploy?.sha) || !sha(deploy.tree?.sha) || deploy.parents?.length !== 2 ||
      !sha(source?.sha) || source.sha !== deploy.parents[1]?.sha || source.tree?.sha !== deploy.tree.sha) {
    throw new Error('Production tree does not match the deployed source commit');
  }
  return source.sha;
}

export async function inspectProduction({ expect, target = 'both', github = api, probe = request }) {
  if (expect !== undefined && !sha(expect)) throw new Error('--expect requires a full commit SHA');
  if (!['both', 'backend', 'web'].includes(target)) throw new Error('--target must be both, backend or web');
  const results = [];
  const add = (name, value, ok) => results.push({ name, value, ok });
  if (target !== 'backend') {
    try {
      const tip = () => github('git/ref/heads/production').object.sha;
      const before = tip();
      if (!sha(before)) throw new Error('Invalid production branch');
      const deploy = github('git/commits/' + before);
      const parent = deploy.parents?.[1]?.sha;
      if (deploy.sha !== before || !sha(parent)) throw new Error('Missing production source');
      const revision = pagesSource(deploy, github('git/commits/' + parent));
      add('Web source', revision, !expect || revision === expect);
      const reports = await Promise.all(hosts.map(host => hostServesCommit(host, before, probe, {
        productionHost: hosts[0],
      })));
      for (const [i, report] of reports.entries()) {
        add(hosts[i], report.served, report.ok && (!expect || revision === expect) && (i !== 0 || !report.redirectedTo));
      }
      if (tip() !== before) add('Production branch', 'moved during check, retry', false);
    } catch (error) {
      add('Web source', error.message, false);
    }
  }
  if (target !== 'web') {
    try {
      const response = await probe('https://api.tinycloud.chat/api/server-info', {
        headers: { 'cache-control': 'no-cache' }, redirect: 'error',
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const { backendRevision, backendVersion } = await response.json();
      if (!sha(backendRevision) || !backendVersion) throw new Error('Missing backend release identity');
      add('Backend', backendRevision + ' (' + backendVersion + ')', !expect || expect === backendRevision);
    } catch (error) {
      add('Backend', error.message, false);
    }
  }
  return results;
}

// An ancestor is evidence of inclusion, not proof that a later PR didn't revert the behavior.
export function includesPullRequest(pr, expected, github = api) {
  if (!pr.merged || pr.base?.ref !== 'main' || !sha(pr.merge_commit_sha) || !sha(expected)) return false;
  if (pr.merge_commit_sha === expected) return true;
  const comparison = github('compare/' + pr.merge_commit_sha + '...' + expected + '?per_page=1');
  return comparison.status === 'ahead' && comparison.merge_base_commit?.sha === pr.merge_commit_sha;
}

async function main() {
  const { values } = parseArgs({ options: {
    expect: { type: 'string' }, target: { type: 'string' }, pr: { type: 'string', multiple: true },
  } });
  if (values.expect !== undefined && !sha(values.expect)) throw new Error('--expect requires a full commit SHA');
  for (const number of values.pr ?? []) {
    if (!/^[1-9][0-9]*$/.test(number)) throw new Error('--pr needs a PR number');
    const pr = api('pulls/' + number);
    const state = pr.merged ? 'merged ' + pr.merge_commit_sha : pr.state === 'closed' ? 'closed without merge'
      : pr.draft ? 'draft' : 'open';
    console.log('#' + number, state, 'base', pr.base.ref, pr.html_url);
    if (values.expect && !includesPullRequest(pr, values.expect)) {
      console.error('CHECK #' + number + ' lacks a main merge in the requested revision');
      process.exitCode = 1;
    }
  }
  if (!values.expect) console.log('Inventory only. Pass --expect <source SHA> to verify a rollout.');
  console.log('Main', api('git/ref/heads/main').object.sha);
  const results = await inspectProduction(values);
  for (const { name, value, ok } of results) console.log(ok ? 'OK' : 'CHECK', name, value);
  if (!results.every(r => r.ok)) process.exitCode = 1;
  const [bots] = api('actions/workflows/deploy-bots-phala.yml/runs?per_page=1').workflow_runs;
  console.log('Last private bots workflow', bots?.conclusion || bots?.status || 'unknown', bots?.html_url ?? '');
  console.log('Check the requested bots ref in the run summary and test the feature with an eligible account.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
