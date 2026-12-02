import test from 'node:test';
import assert from 'node:assert/strict';
import { createStaticServer } from '../static-server.mjs';
import { checkDeployment, gitIsAncestor, gitApiChanged } from '../scripts/check-deployment.mjs';
import { deploysService } from '../lib/deploy-filters.mjs';

async function fixture(t, overrides = {}) {
  const apiUrl = 'http://127.0.0.1:9999';
  const servers = ['customer', 'admin'].map(kind => createStaticServer(kind, { apiUrl }));
  for (const server of servers) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  }
  const [customerUrl, adminUrl] = servers.map(server => `http://127.0.0.1:${server.address().port}`);
  const request = async (url, options) => {
    if (!url.startsWith(apiUrl)) return fetch(url, options);
    const path = new URL(url).pathname;
    if (overrides[path]) return overrides[path]();
    const origin = options.headers.origin;
    if (origin && (origin === 'https://untrusted.invalid' || (path.startsWith('/api/admin/') && origin === customerUrl))) return new Response('{}', { status: 403 });
    if (path.includes('dashboard')) return new Response('{}', { status: 401 });
    if (path === '/login') return new Response('{}', { status: 404 });
    return Response.json(path === '/api/health' ? { status: 'ready', database: 'postgresql' } : { plans: [{ id: 'daily' }], paymentProvider: 'mesomb' }, {
      headers: origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {},
    });
  };
  return { customerUrl, adminUrl, apiUrl, request };
}

test('deployment checks real frontend routing, configuration and revisioned caching', async t => {
  assert.equal((await checkDeployment(await fixture(t))).length, 5);
});
for (const [name, health] of [
  ['bootstrap', { status: 'bootstrap', database: 'ready' }],
  ['local database', { status: 'ready', database: 'local' }],
]) test(`deployment rejects ${name}`, async t => {
  const options = await fixture(t, { '/api/health': () => Response.json(health) });
  await assert.rejects(checkDeployment(options));
});
test('deployment rejects unavailable API', async t => {
  const options = await fixture(t, { '/api/health': () => new Response('{}', { status: 503 }) });
  // A 503 that lasts through the retries still fails the check.
  await assert.rejects(checkDeployment({ ...options, retryDelayMs: 0 }), /expected HTTP 200, received 503/);
});
test('deployment rejects wrong payment provider', async t => {
  const options = await fixture(t, { '/api/plans': () => Response.json({ plans: [{}], paymentProvider: 'mock' }) });
  await assert.rejects(checkDeployment(options), /Unexpected payment provider/);
});

test('retirement deployment smoke validates the effective runtime policy', async t => {
 const policy={authenticatorRetired:true,supportedCustomerMethods:['pin','passkey'],supportedAdminMethods:['password','passkey']};
 const options=await fixture(t,{'/api/authentication-policy':()=>Response.json(policy)});
 assert.equal((await checkDeployment({...options,expectAuthenticatorRetired:true})).length,6);
 policy.authenticatorRetired=false;
 await assert.rejects(checkDeployment({...options,expectAuthenticatorRetired:true}),/sign-in must be disabled/);
});

// A service still restarting during a deploy: connection errors and 502/503
// are retried, a wrong answer is not, and a lasting failure names the request.
test('deployment retries a service that is still restarting, never a wrong answer', async t => {
  let health = 0, plans = 0;
  const flaky = await fixture(t, {
    '/api/health': () => { if (++health < 3) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); return Response.json({ status: 'ready', database: 'postgresql' }); },
  });
  assert.equal((await checkDeployment({ ...flaky, retryDelayMs: 0 })).length, 5);
  assert.equal(health, 3);
  const starting = await fixture(t, { '/api/health': () => (++plans < 2 ? new Response('', { status: 503 }) : Response.json({ status: 'ready', database: 'postgresql' })) });
  assert.equal((await checkDeployment({ ...starting, retryDelayMs: 0 })).length, 5);
  const down = await fixture(t, { '/api/health': () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); } });
  await assert.rejects(checkDeployment({ ...down, retryDelayMs: 0 }), /GET http:\/\/127\.0\.0\.1:9999\/api\/health failed after 4 attempts: ECONNREFUSED/);
  let wrong = 0;
  const unavailable = await fixture(t, { '/api/health': () => { wrong++; return new Response('{}', { status: 500 }); } });
  await assert.rejects(checkDeployment({ ...unavailable, retryDelayMs: 0 }), /expected HTTP 200, received 500/);
  assert.equal(wrong, 1, 'an error answer is reported at once');
});

// #319: a deploy Render reports as live, while the old release still serves.
test('deployment waits until every service serves this release, then checks it', async t => {
  const { expectedRevisions } = await import('../scripts/check-deployment.mjs');
  const options = await fixture(t), revisions = await expectedRevisions();
  // The local servers serve this checkout: the wait ends at once and the checks run.
  const passed = await checkDeployment({ ...options, expectedRelease: { revisions }, releasePollMs: 0 });
  assert.deepEqual([passed.length, passed[0]], [6, 'Every service serves this release']);

  // An old customer release for two polls, then this one.
  let polls = 0;
  const switching = { ...options, request: async (url, init) => {
    if (url === `${options.customerUrl}/version.json` && ++polls <= 2) return Response.json({ revision: 'old-release' });
    return options.request(url, init);
  } };
  assert.equal((await checkDeployment({ ...switching, expectedRelease: { revisions }, releasePollMs: 0 })).length, 6);
  assert.equal(polls, 3);

  // Never switching: fails with what is served and what was expected.
  const stuck = { ...options, request: async (url, init) => url === `${options.adminUrl}/version.json` ? Response.json({ revision: 'old-admin' }) : options.request(url, init) };
  await assert.rejects(checkDeployment({ ...stuck, expectedRelease: { revisions }, releaseWaitMs: 30, releasePollMs: 5 }),
    new RegExp(`Not serving this release after 0 s: admin serves old-admin, expected ${revisions.admin.join(' or ')}`));
});

test('deployment checks the API commit once the API reports one', async t => {
  const release = (value) => ({ '/api/health': () => Response.json({ status: 'ready', database: 'postgresql', ...(value ? { release: value } : {}) }) });
  const options = await fixture(t, release('45cfe2414a1b'));
  assert.equal((await checkDeployment({ ...options, expectedRelease: { commit: '45cfe2414a1b2c3d' }, releasePollMs: 0 })).length, 6);
  const old = await fixture(t, release('240a8e63aaaa'));
  await assert.rejects(checkDeployment({ ...old, expectedRelease: { commit: '45cfe2414a1b' }, releaseWaitMs: 0 }), /api serves 240a8e63aaaa, expected 45cfe2414a1b/);
  // An API from before the field existed isn't held back by it.
  const before = await fixture(t, release(null));
  assert.equal((await checkDeployment({ ...before, expectedRelease: { commit: '45cfe2414a1b' }, releasePollMs: 0 })).length, 6);
});

// Back-to-back merges (#584): Render deployed the earlier commit and recorded the
// deployment against the later one.
test('a commit Render did not deploy is reported, not failed, when the API serves an earlier commit on the way to it', async t => {
  const health = (value) => ({ '/api/health': () => Response.json({ status: 'ready', database: 'postgresql', release: value }) });
  const earlier = await fixture(t, health('fd7c72b9aaaa')), notices = [], asked = [];
  const passed = await checkDeployment({ ...earlier, expectedRelease: { commit: '50f098bc1234' }, releaseWaitMs: 0, notices,
    isAncestor: async (older, newer) => { asked.push([older, newer]); return true; } });
  assert.deepEqual(asked, [['fd7c72b9aaaa', '50f098bc1234']]);
  assert.equal(passed.length, 6, 'the other checks still ran, against what is live');
  assert.match(passed[0], /was not deployed/);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /50f098bc\) was not deployed: the API serves fd7c72b9, an earlier commit/);
  assert.match(notices[0], /Deploy it by hand in Render/);
  // The normal case: this commit is served, nothing is reported.
  const live = await fixture(t, health('50f098bc1234')), quiet = [];
  const normal = await checkDeployment({ ...live, expectedRelease: { commit: '50f098bc1234' }, releasePollMs: 0, notices: quiet, isAncestor: async () => { throw Error('not asked'); } });
  assert.equal(normal[0], 'Every service serves this release'); assert.deepEqual(quiet, []);
  // A commit that is not on the way to this one (a rollback, another branch) still fails.
  const other = await fixture(t, health('240a8e63aaaa'));
  await assert.rejects(checkDeployment({ ...other, expectedRelease: { commit: '50f098bc1234' }, releaseWaitMs: 0, isAncestor: async () => false }), /api serves 240a8e63aaaa, expected 50f098bc1234/);
  // While the wait still has time, an earlier commit is a deploy in progress: keep waiting.
  let calls = 0;
  const switching = await fixture(t, { '/api/health': () => Response.json({ status: 'ready', database: 'postgresql', release: ++calls < 3 ? 'fd7c72b9aaaa' : '50f098bc1234' }) });
  const waited = await checkDeployment({ ...switching, expectedRelease: { commit: '50f098bc1234' }, releasePollMs: 0, isAncestor: async () => true });
  assert.equal(waited[0], 'Every service serves this release');
});

// Each service builds only when its own files change (#676).
test('an API left on an earlier commit is up to date when none of its files changed since', async t => {
  const health = { '/api/health': () => Response.json({ status: 'ready', database: 'postgresql', release: 'fd7c72b9aaaa' }) };
  const kept = await fixture(t, health), asked = [];
  const passed = await checkDeployment({ ...kept, expectedRelease: { commit: '50f098bc1234' }, releaseWaitMs: 0, notices: asked,
    apiChanged: async () => false, isAncestor: async () => { throw Error('not asked'); } });
  assert.equal(passed[0], 'Every service serves this release (the API stays on fd7c72b9: none of its files changed since)');
  assert.deepEqual(asked, [], 'nothing to report: this is the normal case for a change to one site');
  // Its files did change: it is behind, as before.
  const behind = await fixture(t, health);
  await assert.rejects(checkDeployment({ ...behind, expectedRelease: { commit: '50f098bc1234' }, releaseWaitMs: 0, apiChanged: async () => true, isAncestor: async () => false }), /api serves fd7c72b9aaaa, expected 50f098bc1234/);
});

test('whether the API changed between two commits is read from this checkout', async () => {
  const { execFileSync } = await import('node:child_process');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  assert.equal(await gitApiChanged('0123456789abcdef0123456789abcdef01234567', head), true, 'an unknown commit counts as changed');
  assert.equal(await gitApiChanged('not a commit', head), true);
  let parent; try { parent = git('rev-parse', 'HEAD~1'); } catch { return; }
  assert.equal(await gitApiChanged(head, parent), true, 'a later commit is not "unchanged since"');
  const files = git('diff', '--name-only', parent, head).split('\n').filter(Boolean);
  assert.equal(await gitApiChanged(parent, head), deploysService('ndahi-api', files));
});

test('ancestry is read from this checkout, and an unknown commit is not an ancestor', async () => {
  const { execFileSync } = await import('node:child_process');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  let parent; try { parent = git('rev-parse', 'HEAD~1'); } catch { return; }
  assert.equal(await gitIsAncestor(parent, head), true);
  assert.equal(await gitIsAncestor(parent.slice(0, 8), head), true, 'the API reports a short commit');
  assert.equal(await gitIsAncestor(head, parent), false);
  assert.equal(await gitIsAncestor(head, head), false, 'the same commit is served, not behind');
  assert.equal(await gitIsAncestor('0123456789abcdef0123456789abcdef01234567', head), false);
  assert.equal(await gitIsAncestor('main; rm -rf x', head), false);
});

test('the API health names the commit Render deployed, and nothing else', async t => {
  const { createServer, createStore } = await import('../server.mjs');
  const health = async (env) => {
    const app = createServer({ store: createStore({ persistent: false }), validateConfig: false, env: { NODE_ENV: 'test', BILLING_WORKER_ENABLED: 'false', NETWORK_QUEUE_ENABLED: 'false', BOOTSTRAP_MODE: 'false', LOG_LEVEL: 'silent', ...env } });
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { app.closeAllConnections(); app.close(resolve); }));
    return (await fetch(`http://127.0.0.1:${app.address().port}/api/health`)).json();
  };
  assert.equal((await health({ RENDER_GIT_COMMIT: '45cfe2414a1b2c3d4e5f60718293a4b5c6d7e8f9' })).release, '45cfe2414a1b2c3d4e5f60718293a4b5c6d7e8f9');
  assert.equal('release' in (await health({})), false);
  assert.equal('release' in (await health({ RENDER_GIT_COMMIT: 'not a commit <script>' })), false);
});
