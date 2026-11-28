import test from 'node:test';
import assert from 'node:assert/strict';
import { createStaticServer } from '../static-server.mjs';
import { checkDeployment } from '../scripts/check-deployment.mjs';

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
