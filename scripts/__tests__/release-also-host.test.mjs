import { test } from 'node:test';
import { includesPullRequest, inspectProduction, pagesSource } from '../release/status.mjs';
import assert from 'node:assert/strict';
import { explainUnservedHost, hostServesCommit } from '../release/lib.mjs';

// The other web hosts of the product are checked WITHOUT following redirects, so a host that sends visitors to the
// production site is reported as redirecting, never as serving the production site's commit.
const COMMIT = 'a'.repeat(40);
const OPTIONS = { productionHost: 'tinycloud.one' };
const redirect = (status, location) => async () => new Response(null, { status, headers: location === undefined ? {} : { location } });

test('a host that redirects to the production host is accepted and says it redirected', async () => {
  for (const status of [301, 302, 307, 308]) {
    const result = await hostServesCommit('tinycloud.chat', COMMIT, redirect(status, `https://tinycloud.one/version.json?deploy=${COMMIT}`), OPTIONS);
    assert.deepEqual(result, { ok: true, served: `a ${status} redirect to tinycloud.one`, redirectedTo: 'tinycloud.one' });
  }
  const relative = await hostServesCommit('tinycloud.one', COMMIT, redirect(302, '/version.json'), { productionHost: 'tinycloud.one' });
  assert.equal(relative.redirectedTo, 'tinycloud.one');
});

test('a redirect elsewhere, to a lookalike, to plain http or without a Location is not accepted', async () => {
  for (const location of ['https://example.com/', 'https://tinycloud.one.evil.example/', 'https://www.tinycloud.one/', 'https://tinycloud.one:8443/', 'http://tinycloud.one/']) {
    const result = await hostServesCommit('tinycloud.chat', COMMIT, redirect(302, location), OPTIONS);
    assert.equal(result.ok, false, location);
    assert.equal(result.redirectedTo, undefined);
    assert.match(result.served, /^a 302 redirect to .*, not tinycloud\.one$/);
  }
  const none = await hostServesCommit('tinycloud.chat', COMMIT, redirect(302), OPTIONS);
  assert.equal(none.ok, false);
  assert.match(none.served, /no valid Location/);
  assert.match(explainUnservedHost('tinycloud.chat', none.served, COMMIT), /^tinycloud\.chat answered a 302 redirect to no valid Location.*somewhere other than the production site/);
});

test('with a production host the redirect is not followed; a host serving the commit still passes without redirectedTo', async () => {
  let init;
  const serving = async (_url, requestInit) => {
    init = requestInit;
    return new Response(JSON.stringify({ commit: COMMIT }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  assert.deepEqual(await hostServesCommit('home.tinycloud.xyz', COMMIT, serving, OPTIONS), { ok: true, served: COMMIT });
  assert.equal(init.redirect, 'manual');
  const stale = await hostServesCommit('home.tinycloud.xyz', COMMIT, async () => new Response(JSON.stringify({ commit: 'b'.repeat(40) }), { status: 200, headers: { 'content-type': 'application/json' } }), OPTIONS);
  assert.deepEqual(stale, { ok: false, served: 'b'.repeat(40) });
});

test('without a production host redirects are still followed, as for the production URL itself', async () => {
  let init;
  await hostServesCommit('tinycloud.one', COMMIT, async (_url, requestInit) => { init = requestInit; return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); });
  assert.equal(init.redirect, undefined);
});

const SOURCE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const previous = 'd'.repeat(40);
const deploy = { sha: COMMIT, tree: { sha: TREE }, parents: [{ sha: previous }, { sha: SOURCE }] };
const source = { sha: SOURCE, tree: { sha: TREE } };
function fixture({ revision = SOURCE, stale, move, redirectFrom } = {}) {
  let reads = 0;
  return {
    expect: SOURCE,
    github(path) {
      if (path === 'git/ref/heads/production') return { object: { sha: move && reads++ ? previous : COMMIT } };
      if (path === 'git/commits/' + COMMIT) return deploy;
      if (path === 'git/commits/' + SOURCE) return source;
      throw new Error('Unexpected request');
    },
    async probe(url, options) {
      assert.equal(options.redirect === 'manual' || options.redirect === 'error', true);
      const host = new URL(url).hostname;
      if (host === 'api.tinycloud.chat') return Response.json({ backendRevision: revision, backendVersion: '0.1.1' });
      if (host === redirectFrom) return Response.redirect('https://tinycloud.one/version.json');
      return Response.json({ commit: host === stale ? previous : COMMIT });
    },
  };
}

test('status checks the source tree, three live domains and backend, excluding the previous deployment', async () => {
  const rows = await inspectProduction(fixture());
  assert.deepEqual(rows.map(row => row.name), ['Web source', 'tinycloud.one', 'tinycloud.chat', 'home.tinycloud.xyz', 'Backend']);
  assert.ok(rows.every(row => row.ok));
  assert.equal(pagesSource(deploy, source), SOURCE);
  assert.throws(() => pagesSource(deploy, { ...source, sha: previous }));
  assert.throws(() => pagesSource(deploy, { ...source, tree: { sha: previous } }));
  assert.throws(() => pagesSource({ ...deploy, parents: [] }, source));
});

test('status fails for stale hosts, stale backend, changing production or a redirect on the canonical host', async () => {
  for (const [options, name] of [
    [{ stale: 'tinycloud.chat' }, 'tinycloud.chat'], [{ revision: previous }, 'Backend'],
    [{ move: true }, 'Production branch'], [{ redirectFrom: 'tinycloud.one' }, 'tinycloud.one'],
  ]) {
    const rows = await inspectProduction(fixture(options));
    assert.deepEqual(rows.filter(row => !row.ok).map(row => row.name), [name]);
  }
  assert.ok((await inspectProduction(fixture({ redirectFrom: 'tinycloud.chat' }))).every(row => row.ok));
});

test('partial rollout verifies only the selected surface and rejects malformed expectations', async () => {
  const backend = await inspectProduction({ ...fixture({ stale: 'tinycloud.one' }), target: 'backend' });
  assert.equal(backend.length, 1);
  assert.ok(backend[0].ok);
  const web = await inspectProduction({ ...fixture({ revision: previous }), target: 'web', expect: previous });
  assert.deepEqual(web.filter(row => !row.ok).map(row => row.name), ['Web source', 'tinycloud.one', 'tinycloud.chat', 'home.tinycloud.xyz']);
  await assert.rejects(inspectProduction({ expect: 'main' }), /full commit/);
  await assert.rejects(inspectProduction({ target: 'invalid' }), /--target/);
});

test('a draft, an unlanded stack or a divergent PR cannot pass a release check', () => {
  const pr = { merged: true, base: { ref: 'main' }, merge_commit_sha: previous };
  const included = () => ({ status: 'ahead', merge_base_commit: { sha: previous } });
  assert.equal(includesPullRequest(pr, SOURCE, included), true);
  assert.equal(includesPullRequest(pr, previous), true);
  assert.equal(includesPullRequest({ ...pr, merged: false }, SOURCE, included), false);
  assert.equal(includesPullRequest({ ...pr, base: { ref: 'feature' } }, SOURCE, included), false);
  assert.equal(includesPullRequest(pr, SOURCE, () => ({ ...included(), status: 'diverged' })), false);
  assert.equal(includesPullRequest(pr, SOURCE, () => ({ status: 'ahead' })), false);
});
