import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAssetCatalog } from '../lib/static-assets.mjs';
import { deploysService } from '../lib/deploy-filters.mjs';

// The release each static service should serve, computed from this checkout the
// way the static server computes it (#319): a service's /version.json names the
// revision of the app it serves (v1 or v2; with or without performance metrics).
export async function expectedRevisions(root = process.cwd()) {
  const apps = { customer: ['customer-app', 'customer-app-v2'], admin: ['admin-app', 'admin-app-v2'], store: ['store-app'] }, revisions = {};
  for (const [kind, folders] of Object.entries(apps)) {
    const found = new Set();
    // The customer app may serve its phone screens only (CUSTOMER_LAYOUT, production default).
    for (const folder of folders) for (const telemetry of [false, true]) for (const phoneOnly of kind === 'customer' ? [true, false] : [false])
      found.add((await createAssetCatalog(join(root, folder), { telemetry, phoneOnly })).revision);
    revisions[kind] = [...found];
  }
  return revisions;
}
// The v2 choice cookie for each app (lib/ui-variant.mjs), so a check sees the redesign.
const VARIANT_COOKIES = { customer: 'ndahi_portal_ui=v2', admin: 'ndahi_admin_ui=v2' };

export async function checkDeployment({ customerUrl, adminUrl, storeUrl = '', apiUrl, allowBootstrap = false, expectedProvider = 'mesomb', expectAuthenticatorRetired = false, extended = Boolean(storeUrl), request = fetch, attempts = 4, retryDelayMs = 5000,
  expectedRelease = null, releaseWaitMs = 900000, releasePollMs = 15000, isAncestor = gitIsAncestor, apiChanged = gitApiChanged, notices = [] }) {
  const rawUrls = storeUrl ? [customerUrl, adminUrl, apiUrl, storeUrl] : [customerUrl, adminUrl, apiUrl];
  const bases = rawUrls.map(value => {
    const url = new URL(value);
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, 'Use service origins without credentials or paths');
    assert.ok(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)), 'Services require HTTPS outside localhost');
    return url.origin;
  });
  assert.equal(new Set(bases).size, bases.length, 'Each service must have a distinct origin');
  const [customer, admin, api, store] = bases;
  const passed = [];
  // This check starts when one service finishes deploying, often while another
  // is still restarting: a reset or timed-out connection, or a 502/503 from a
  // service coming up, is retried. A wrong answer never is.
  const get = async (base, path, status = 200, headers = {}) => {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await request(`${base}${path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
      } catch (error) {
        if (attempt >= attempts) throw new Error(`GET ${base}${path} failed after ${attempts} attempts: ${error.cause?.code || error.name || 'network error'}`, { cause: error });
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      if (response.status >= 502 && response.status <= 504 && status < 500 && attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      assert.equal(response.status, status, `${path}: expected HTTP ${status}, received ${response.status}`);
      return response;
    }
  };
  // A deploy reported as live may not be serving yet, or at all (#319): first
  // wait, within a bound, until every service serves this release, so the checks
  // below test it. `expectedRelease`: { revisions: { customer, admin, store }, commit }.
  if (expectedRelease) {
    const deadline = Date.now() + releaseWaitMs, targets = [[customer, 'customer'], [admin, 'admin'], ...(store ? [[store, 'store']] : [])];
    let undeployed = false, apiKept = '';
    for (;;) {
      const behind = [];
      let served = '';
      apiKept = '';
      for (const [base, kind] of targets) {
        const want = expectedRelease.revisions?.[kind];
        if (!want?.length) continue;
        const { revision } = await (await get(base, '/version.json', 200, VARIANT_COOKIES[kind] ? { cookie: VARIANT_COOKIES[kind] } : {})).json();
        if (!want.includes(revision)) behind.push(`${kind} serves ${revision || 'no revision'}, expected ${want.join(' or ')}`);
      }
      if (expectedRelease.commit) {
        // The API names its commit once deployed with it (RENDER_GIT_COMMIT); an API without the field is not checked.
        const { release } = await (await get(api, '/api/health')).json();
        served = release || '';
        const other = release && !String(expectedRelease.commit).startsWith(release) && !release.startsWith(String(expectedRelease.commit));
        // Each service builds only when its own files change (#676): an API on an
        // earlier commit is up to date when nothing it is built from changed since.
        if (other && !(await apiChanged(release, expectedRelease.commit))) apiKept = release;
        else if (other) behind.push(`api serves ${release}, expected ${expectedRelease.commit}`);
      }
      if (!behind.length) break;
      // Back-to-back merges (#584): Render may deploy the earlier commit and record the
      // deployment against the later one. When the wait ends with the API on an
      // ancestor of this commit, this commit was never deployed. Say so and check
      // what is served; failing here would stop Render deploying it at all
      // (autoDeployTrigger: checksPass).
      if (Date.now() >= deadline && served && expectedRelease.commit && await isAncestor(served, expectedRelease.commit)) {
        notices.push(`This commit (${String(expectedRelease.commit).slice(0, 8)}) was not deployed: the API serves ${served.slice(0, 8)}, an earlier commit on the same branch. ` +
          'Nothing is wrong with this commit. Deploy it by hand in Render (Manual Deploy → Deploy latest commit on each service), or let the next merge carry it.');
        passed.push('This commit was not deployed; the checks below ran against the earlier release that is live');
        undeployed = true;
        break;
      }
      if (Date.now() >= deadline) assert.fail(`Not serving this release after ${Math.round(releaseWaitMs / 1000)} s: ${behind.join('; ')}`);
      await new Promise(resolve => setTimeout(resolve, releasePollMs));
    }
    if (!undeployed) passed.push(apiKept ? `Every service serves this release (the API stays on ${apiKept.slice(0, 8)}: none of its files changed since)` : 'Every service serves this release');
  }
  const health = await (await get(api, '/api/health')).json();
  assert.ok(health.status === 'ready' || (allowBootstrap && health.status === 'bootstrap'), 'API must be ready; bootstrap requires explicit opt-in');
  assert.ok(['postgresql', 'ready'].includes(health.database), 'Deployment requires healthy PostgreSQL');
  passed.push('API/database readiness');
  if (expectAuthenticatorRetired) {
    const policy = await (await get(api, '/api/authentication-policy')).json();
    assert.equal(policy.authenticatorRetired, true, 'Authenticator sign-in must be disabled');
    assert.deepEqual(policy.supportedCustomerMethods, ['pin', 'passkey']);
    assert.deepEqual(policy.supportedAdminMethods, ['password', 'passkey']);
    passed.push('Supported PIN/password/passkey authentication policy');
  }
  const plans = await (await get(api, '/api/plans')).json();
  assert.ok(Array.isArray(plans.plans) && plans.plans.length > 0, 'Plan catalogue must not be empty');
  assert.equal(plans.paymentProvider, expectedProvider, 'Unexpected payment provider');
  if (extended) {
    const statusInfo = await (await get(api, '/api/status')).json();
    assert.ok(typeof statusInfo.service === 'string', 'Status endpoint must report service');
    const homeConfig = await (await get(api, '/api/home/config')).json();
    assert.equal(typeof homeConfig.enabled, 'boolean', 'Home config must report enabled boolean');
    await get(api, '/api/purchase/access');
  }
  passed.push('Catalogue and configured provider (live payment still requires acceptance testing)');
  for (const [base, kind] of [[customer, 'customer'], [admin, 'admin']]) {
    if (kind === 'customer') {
      // Customers start on the Wi-Fi start page with its four choices (PhoneHotspot).
      // The frozen v1 pages (while the v2 kill switch is on) keep Buy a bundle.
      const v2 = { cookie: VARIANT_COOKIES.customer }, buyPage = await (await get(base, '/onboarding.html', 200, v2)).text();
      assert.match(buyPage, /id="plans"/);
      const redesign = /<html[^>]* data-ui-variant="v2"/.test(buyPage);
      assert.equal((await get(base, '/', 302, v2)).headers.get('location'), redesign ? '/hotspot' : '/onboarding.html', 'Customers must start on the Wi-Fi start page');
      if (redesign) assert.match(await (await get(base, '/hotspot', 200, v2)).text(), /id="hotspotLanding"/);
    } else assert.equal((await get(base, '/', 302)).headers.get('location'), '/login');
    const page = await get(base, '/login');
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.ok(page.headers.get('content-security-policy'), 'Missing CSP');
    const html = await page.text();
    assert.match(html, /<form\b/i, 'Login form missing');
    const etag = page.headers.get('etag');
    assert.ok(etag, 'Missing page ETag');
    await get(base, '/login', 304, { 'if-none-match': etag });
    const assetPath = html.match(/(?:src|href)="(\/static\/[^"?]+)"/)?.[1];
    assert.ok(assetPath, 'Missing revisioned static asset');
    const asset = await get(base, assetPath);
    assert.match(asset.headers.get('cache-control') || '', /immutable/);
    await asset.arrayBuffer();
    const config = await (await get(base, '/config.js')).text();
    assert.ok(config.includes(JSON.stringify(api)), 'Frontend points at unexpected API');
    assert.ok(config.includes(JSON.stringify(kind)), 'Wrong frontend service');
    passed.push(`${kind} login, API configuration and cache revalidation`);
  }
  await get(customer, '/admin', 404);
  await get(api, '/login', 404);
  await get(api, '/api/account/dashboard', 401);
  await get(api, '/api/admin/dashboard', 401);
  for (const origin of [customer, admin]) {
    const response = await get(api, '/api/plans', 200, { origin });
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    await response.arrayBuffer();
  }
  await get(api, '/api/plans', 403, { origin: 'https://untrusted.invalid' });
  await get(api, '/api/admin/dashboard', 403, { origin: customer });
  if (store) {
    const storePage = await get(store, '/');
    assert.match(storePage.headers.get('content-type') || '', /text\/html/);
    assert.ok(storePage.headers.get('content-security-policy'), 'Missing store CSP');
    const storeHtml = await storePage.text();
    const storeEtag = storePage.headers.get('etag');
    assert.ok(storeEtag, 'Missing store ETag');
    await get(store, '/', 304, { 'if-none-match': storeEtag });
    const storeAsset = storeHtml.match(/(?:src|href)="(\/static\/[^"?]+)"/)?.[1];
    assert.ok(storeAsset, 'Missing revisioned store static asset');
    assert.match((await get(store, storeAsset)).headers.get('cache-control') || '', /immutable/);
    const storeConfig = await (await get(store, '/config.js')).text();
    assert.ok(storeConfig.includes(JSON.stringify(api)), 'Store points at unexpected API');
    assert.ok(storeConfig.includes('"store"'), 'Wrong store service config');
    const cat = await get(api, '/api/store/catalogue', 200, { origin: store });
    assert.equal(cat.headers.get('access-control-allow-origin'), store);
    await cat.arrayBuffer();
    const ctx = await (await get(api, '/api/account/store/context', 200, { origin: store })).json();
    assert.equal(ctx.authenticated, false);
    await get(api, '/api/admin/dashboard', 403, { origin: store });
    passed.push('Store service, configuration, catalogue, and CORS');
  }
  passed.push('Service separation, authentication gates and CORS');
  return passed;
}

// Whether `older` is an earlier commit on the way to `newer`, from this checkout's
// history. An unknown commit (a shallow checkout that does not reach it) is not one.
export async function gitIsAncestor(older, newer, root = process.cwd()) {
  if (!/^[0-9a-f]{7,40}$/.test(String(older)) || !/^[0-9a-f]{7,40}$/.test(String(newer))) return false;
  if (String(newer).startsWith(older) || String(older).startsWith(newer)) return false;
  const { execFile } = await import('node:child_process');
  return new Promise(resolve => execFile('git', ['merge-base', '--is-ancestor', older, newer], { cwd: root }, error => resolve(!error)));
}

// Whether anything the API is built from changed between two commits
// (lib/deploy-filters.mjs). When that cannot be read, it is taken as changed.
export async function gitApiChanged(older, newer, root = process.cwd()) {
  if (!/^[0-9a-f]{7,40}$/.test(String(older)) || !/^[0-9a-f]{7,40}$/.test(String(newer))) return true;
  if (!(await gitIsAncestor(older, newer, root))) return true;
  const { execFile } = await import('node:child_process');
  const files = await new Promise(resolve => execFile('git', ['diff', '--name-only', older, newer], { cwd: root, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout) => resolve(error ? null : stdout.split('\n').filter(Boolean))));
  return files === null || deploysService('ndahi-api', files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const notices = [];
    // After a deploy (SMOKE_EXPECT_RELEASE=true), the checked-out commit is the release to wait for.
    const expectedRelease = process.env.SMOKE_EXPECT_RELEASE === 'true'
      ? { revisions: await expectedRevisions(), commit: process.env.SMOKE_EXPECTED_COMMIT || '' } : null;
    const checks = await checkDeployment({
      customerUrl: process.env.CUSTOMER_APP_URL || 'https://portal.ndahiconnect.net',
      adminUrl: process.env.ADMIN_APP_URL || 'https://admin.ndahiconnect.net',
      storeUrl: process.env.STORE_APP_URL || '',
      apiUrl: process.env.API_URL || 'https://api.ndahiconnect.net',
      allowBootstrap: process.env.SMOKE_ALLOW_BOOTSTRAP === 'true',
      expectAuthenticatorRetired: process.env.SMOKE_EXPECT_AUTHENTICATOR_RETIRED === 'true',
      expectedProvider: process.env.SMOKE_PAYMENT_PROVIDER || 'mesomb',
      expectedRelease, notices,
      ...(Number(process.env.SMOKE_RELEASE_WAIT_MS) > 0 ? { releaseWaitMs: Number(process.env.SMOKE_RELEASE_WAIT_MS) } : {}),
    });
    for (const check of checks) console.log(`PASS ${check}`);
    // Shown on the run's summary page in GitHub Actions.
    for (const notice of notices) console.log(`::warning title=Commit not deployed::${notice}`);
  } catch (error) {
    console.error(`Deployment smoke check failed: ${error instanceof assert.AssertionError || /^GET \S+ failed after/.test(error.message) ? error.message : 'Request failed or service URL is invalid'}`);
    process.exitCode = 1;
  }
}
