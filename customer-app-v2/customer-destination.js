// Navigation is presentation only. Every destination still authenticates and
// authorizes its own account, checkout, device and router actions on the server.
const views = ['home','bundles','vouchers','payments','account','devices','sessions','sessionActivity','accountSecurity','managePlan','billing'];
export function customerDestination(input, fallback = '/dashboard') {
  if (typeof input !== 'string' || input.length > 1500 || input[0] !== '/' || input.slice(0, 2) === '//') return fallback;
  let decoded = input;
  try {
    for (let i = 0; i < 3; i++) {
      if (/[\\\x00-\x20\x7f]/.test(decoded) || decoded.slice(0, 2) === '//') return fallback;
      const next = decodeURIComponent(decoded); if (next === decoded) break; decoded = next;
    }
    if (/[\\\x00-\x20\x7f]/.test(decoded) || decoded.slice(0, 2) === '//') return fallback;
    const url = new URL(input, 'https://portal.invalid');
    if (url.origin !== 'https://portal.invalid' || url.username || url.password) return fallback;
    const clean = new URL('/dashboard', url.origin);
    if (['/dashboard','/dashboard.html'].includes(url.pathname)) {
      if (url.hash && !views.includes(url.hash.slice(1))) return fallback;
      clean.hash = url.hash;
      // These open a verified setup panel; they never grant access.
      if (url.searchParams.get('setup') === 'passkey') clean.searchParams.set('setup', 'passkey');
      const main = url.searchParams.get('main-device');
      if (/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/i.test(main || '')) clean.searchParams.set('main-device', main.toUpperCase());
    } else if (url.pathname === '/pair-review.html') {
      const request = url.searchParams.get('request');
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(request || '')) return fallback;
      clean.pathname = '/pair-review.html'; clean.searchParams.set('request', request);
    } else if (url.pathname === '/voucher-ready.html') {
      clean.pathname = '/voucher-ready.html';
      const payment = url.searchParams.get('payment');
      if (payment && !/^[A-Za-z0-9_-]{1,100}$/.test(payment)) return fallback;
      if (payment) clean.searchParams.set('payment', payment);
      // A saved code opened from Saved vouchers (#356).
      const voucher = url.searchParams.get('voucher');
      if (voucher && !/^[A-Za-z0-9_-]{1,100}$/.test(voucher)) return fallback;
      if (voucher && !payment) clean.searchParams.set('voucher', voucher);
    } else if (url.pathname === '/voucher-connect.html') {
      // A purchase started from a scan comes back to it (#412). The scan is kept
      // in this tab's session storage, never in the address.
      clean.pathname = '/voucher-connect.html';
      const mac = url.searchParams.get('mac'), address = url.searchParams.get('address');
      if (/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/i.test(mac || '') && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address || '')) {
        clean.searchParams.set('mac', mac.toUpperCase()); clean.searchParams.set('address', address);
      }
    } else if (url.pathname === '/voucher-entry.html') {
      // Save to my account (#684) comes back here signed in; the page saves the
      // voucher this browser started. The address carries nothing but the wish.
      if (url.searchParams.get('save') !== '1') return fallback;
      clean.pathname = '/voucher-entry.html'; clean.searchParams.set('save', '1');
    } else if (url.pathname === '/replace-device.html') {
      // Replace a device (#350) comes back to itself after sign-in, with this
      // device's Wi-Fi details and the slot chosen; it grants nothing by itself.
      clean.pathname = '/replace-device.html';
      const mac = url.searchParams.get('mac'), address = url.searchParams.get('address'), slot = url.searchParams.get('slot');
      if (/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/i.test(mac || '') && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address || '')) {
        clean.searchParams.set('mac', mac.toUpperCase()); clean.searchParams.set('address', address);
      }
      if (/^[A-Za-z0-9_:-]{1,120}$/.test(slot || '')) clean.searchParams.set('slot', slot);
    } else if (['/onboarding','/onboarding.html'].includes(url.pathname)) {
      const action = url.searchParams.get('action');
      if (action !== null && !['renew','switch'].includes(action)) return fallback;
      clean.pathname = '/onboarding.html';
      if (action) clean.searchParams.set('action', action);
      const plan = url.searchParams.get('plan');
      if (/^[A-Za-z0-9_-]{1,80}$/.test(plan || '')) clean.searchParams.set('plan', plan);
      if (url.searchParams.get('upgrade') === '1') clean.searchParams.set('upgrade', '1');
    } else return fallback;
    return clean.pathname + clean.search + clean.hash;
  } catch (_) { return fallback; }
}
export function customerEntry({ next, evidence, accountOnly, hasCandidate, hotspotEnabled, now = Date.now() }) {
  const target = customerDestination(next);
  const fresh = evidence && evidence.version === 1 && Number.isFinite(Date.parse(evidence.expiresAt)) && Date.parse(evidence.expiresAt) > now;
  if (!fresh || !evidence.account || !evidence.network || !evidence.subscription || !evidence.router || !evidence.hotspot || evidence.account.state !== 'authenticated') return target;
  if (target.startsWith('/voucher-ready.html') || target.startsWith('/pair-review.html') || target.startsWith('/replace-device.html') || target.startsWith('/voucher-entry.html')) return target; // retain the voucher (or the replacement) before connection handoff
  const inside = evidence.network.state === 'confirmed';
  if (!accountOnly && ['expired','exhausted','none'].includes(evidence.subscription.state) && target === '/dashboard') return '/onboarding.html';
  if (!accountOnly && hotspotEnabled && hasCandidate && inside && evidence.subscription.state === 'active' && evidence.router.state === 'reachable' && evidence.hotspot.state !== 'authenticated') {
    return '/hotspot?next=' + encodeURIComponent(target);
  }
  return target;
}
