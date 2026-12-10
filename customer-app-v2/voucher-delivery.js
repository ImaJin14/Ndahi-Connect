// A browser click offers a file; it cannot prove the customer saved it.
export function automaticVoucherDownload({ supported, standalone, apple, webView, captive } = {}) {
  return supported === true && standalone === true && !apple && !webView && !captive;
}
export function purchaseVoucherDestination(paymentId) {
  return '/voucher-ready.html' + (/^[A-Za-z0-9_-]{1,100}$/.test(paymentId || '') ? '?payment=' + encodeURIComponent(paymentId) : '');
}
export function purchasedVoucher(result, paymentId) {
  const payments = (result.payments || []).filter(p => p.status === 'paid' && p.confirmedAt && p.fulfillmentStatus !== 'needs_review' && (!paymentId || p.id === paymentId));
  const ids = new Set(payments.map(p => p.id));
  // A Personal Unlimited voucher waits, not yet used, until its first connection (#367).
  return (result.vouchers || []).filter(v => ids.has(v.paymentId) && /^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(v.code || '') && ['available', 'active', 'expired', 'exhausted'].includes(v.status))
    .sort((a, b) => (Date.parse(b.activatedAt || b.createdAt) || 0) - (Date.parse(a.activatedAt || a.createdAt) || 0))[0] || null;
}
// A saved code opened from Saved vouchers (#356): any of this account's own vouchers by id.
export function savedVoucher(result, voucherId) {
  return (result.vouchers || []).find(v => v.id === voucherId && /^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(v.code || '') && ['available', 'active', 'expired', 'exhausted'].includes(v.status)) || null;
}
// `words` carries the caller's translated messages (the Vouchers tab, #761).
export async function downloadVoucherPdf({ api, id, fetcher = fetch, document: doc = document, urls = URL, words = {} }) {
  const response = await fetcher(api + '/api/account/vouchers/' + encodeURIComponent(id) + '/download', { credentials: 'include', cache: 'no-store', headers: { accept: 'application/pdf' } });
  if (!response.ok) throw Error(response.status === 401 ? words.signIn || 'Sign in again to download your saved voucher.' : words.unavailable || 'The PDF is temporarily unavailable. Your payment and saved voucher are unchanged. Try again or use Vouchers in Dashboard.');
  const blob = await response.blob();
  if (!(response.headers.get('content-type') || '').toLowerCase().startsWith('application/pdf') || await blob.slice(0, 5).text() !== '%PDF-') throw Error(words.unavailable || 'The PDF is unavailable. Try again from your saved vouchers.');
  const url = urls.createObjectURL(blob), link = doc.createElement('a');
  link.href = url; link.download = 'ndahi-voucher-' + String(id).replace(/[^a-zA-Z0-9_-]/g, '_') + '.pdf';
  try { doc.body.appendChild(link); link.click(); } finally { link.remove(); const cleanup = setTimeout(() => urls.revokeObjectURL(url), 60000); if (cleanup && typeof cleanup.unref === "function") cleanup.unref(); }
  return words.offered || 'Voucher PDF offered to your browser. If no file appears, try Download Voucher again or open Vouchers in your normal browser.';
}
