import { palette as c, escapeHtml as h, money, doualaTime } from "./brand.mjs";
import { speedText } from "../shared-app/bundle-speed.js";
import { maskPhone } from "./reservations.mjs";

// Email, portal preview and PDF use the same frozen receipt details (BILL-002).
export function paymentMethodLabel(payment) {
  if (payment.provider === "mock") return "Test payment";
  const network = String(payment.network || "").toLowerCase();
  if (network === "mtn") return "MTN Mobile Money";
  if (network === "orange") return "Orange Money";
  // Card payments (lib/card-payments.mjs): "Visa •••• 4242", or "Card" before it is known.
  if (network === "card") return payment.card?.last4 ? `${payment.card.brand || "Card"} •••• ${payment.card.last4}` : "Card";
  // Historical records may not have a network. Never invent one from the processor.
  return "Mobile Money";
}

function allowances(plan = {}) {
  const hours = Number(plan.validityHours);
  return {
    data: plan.quotaGb === null ? "Unlimited (fair use applies)" : plan.quotaGb == null ? "Not recorded" : `${plan.quotaGb} GB`,
    validity: !Number.isFinite(hours) || hours <= 0 ? "Not recorded"
      : hours % 24 === 0 ? `${hours / 24} ${hours === 24 ? "day" : "days"}` : `${hours} hours`,
    devices: plan.deviceLimit == null ? "Not recorded" : `${plan.deviceLimit} ${Number(plan.deviceLimit) === 1 ? "device" : "devices"}`,
    // The bundle's speed limit as bought (#263); none for a bundle without one.
    speed: speedText(plan, { devices: plan.deviceLimit }),
  };
}

// "MTN Mobile Money fee": the fee the provider added on top of the price (#297).
const feeName = (receipt) => receipt.network === "card" ? "Card payment fee"
  : paymentMethodLabel({ ...receipt, provider: receipt.provider === "mock" ? "" : receipt.provider }) + " fee";
const hasFee = (receipt) => Number.isFinite(receipt.fee) && Number.isFinite(receipt.total);

function details(receipt) {
  const currency = receipt.currency || "XAF";
  return {
    // What the customer paid in all: the price plus the fee when it is known.
    amount: money(hasFee(receipt) ? receipt.total : receipt.amount, currency),
    price: money(receipt.amount, currency),
    ...(hasFee(receipt) ? { fee: money(receipt.fee, currency), feeName: feeName(receipt) } : {}),
    paidAt: doualaTime(receipt.paidAt),
    method: paymentMethodLabel(receipt),
    reference: receipt.providerReference || "Not recorded for this historical payment",
    plan: receipt.plan?.name || "Package",
    ...allowances(receipt.plan),
    ...(receipt.accessMode === "home" ? { devices: "Shared Home access; no household device-count limit" } : {}),
  };
}

const refundMessages = {
  requested: "Refund requested; awaiting review.",
  pending: "Refund pending provider confirmation.",
  completed: "This payment has been refunded.",
  failed: "The refund could not be completed. Contact support.",
};

// `activation` is the bundle's Wi-Fi state for the receipt screen (#369):
// { state: "active", at } | { state: "activating" } | { state: "waiting" } | { state: "none" }.
export function receiptView(receipt, refund, activation = null) {
  const d = details(receipt), plan = receipt.plan || {};
  const refundMessage = Object.hasOwn(refundMessages, refund?.status) ? refundMessages[refund.status] : undefined;
  return {
    number: receipt.number, paymentId: receipt.paymentId, customerName: receipt.customerName || "Customer", payerPhone: receipt.payerPhone || null,
    // The receipt screen (#369): its NDAHI payment ID, the amounts as numbers
    // (the fee and total "confirmed" only when the provider reported them), the
    // network, the masked number, the bundle's own terms and the Wi-Fi state.
    // The provider gave no reference when what was recorded is NDAHI's own payment
    // id (#597): the screen then shows "NDAHI payment ID" with the short id, which a
    // receipt numbered "NC-2411-0457" has as "NC-PAY-2411-0457".
    paymentNumber: receipt.paymentNumber || (/^NC-\d{4}-\d{4,}$/.test(receipt.number || "") ? receipt.number.replace(/^NC-/, "NC-PAY-") : null),
    paidAt: receipt.paidAt || null, network: receipt.network || null, test: receipt.provider === "mock",
    // The card that paid (brand and last four only), for a card payment.
    ...(receipt.card?.last4 ? { card: { brand: receipt.card.brand || "Card", last4: receipt.card.last4 } } : {}),
    providerRef: receipt.providerReference && receipt.providerReference !== receipt.paymentId ? receipt.providerReference : null,
    payerPhoneMasked: receipt.payerPhone ? maskPhone(receipt.payerPhone) || null : null,
    amounts: { price: receipt.amount, fee: hasFee(receipt) ? receipt.fee : null, total: hasFee(receipt) ? receipt.total : null, currency: receipt.currency || "XAF", confirmed: receipt.feeReported === true },
    terms: { accessType: plan.accessType || null, deviceSlots: plan.deviceSlots ?? null, validityHours: Number.isFinite(Number(plan.validityHours)) ? Number(plan.validityHours) : null,
      quotaGb: plan.quotaGb === undefined ? undefined : plan.quotaGb, deviceLimit: plan.deviceLimit ?? null },
    ...(activation ? { activation } : {}),
    plan: { name: d.plan }, methodLabel: d.method, amountLabel: d.amount, paidAtLabel: d.paidAt,
    priceLabel: d.price, ...(d.fee ? { feeLabel: d.fee, feeName: d.feeName } : {}),
    dataLabel: d.data, validityLabel: d.validity, deviceLabel: d.devices, ...(d.speed ? { speedLabel: d.speed } : {}), providerReference: d.reference,
    ...(refundMessage ? { refundStatus: refund.status, refundMessage } : {}),
    // "Refund requested · 25 Nov" on the receipt (#652): when it was asked for.
    ...(refund ? { refund: { status: refund.status, requestedAt: refund.requestedAt || null } } : {}),
  };
}

const label = `font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:${c.muted}`;
const row = (name, value, last = false) =>
  `<tr><th scope="row" style="text-align:left;font-weight:400;color:${c.muted};padding:10px 12px 10px 0;${last ? "" : `border-bottom:1px solid ${c.line};`}vertical-align:top">${h(name)}</th>` +
  `<td style="text-align:right;padding:10px 0;${last ? "" : `border-bottom:1px solid ${c.line};`}word-break:break-word">${h(value)}</td></tr>`;

export function receiptDocument(receipt) {
  const d = details(receipt);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<title>NDAHI Connect receipt ${h(receipt.number)}</title>
<style>
@page { size: A4; margin: 14mm; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
@media print { body, .page { background: #ffffff !important; } .page { padding: 0 !important; } .sheet { border: 0 !important; } .screen-only { display: none !important; } }
@media (max-width: 480px) { .pad { padding-left: 18px !important; padding-right: 18px !important; } .amount { font-size: 30px !important; } }
</style>
</head>
<body style="margin:0;padding:0;background:${c.page}">
<table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" style="background:${c.page};padding:24px 12px">
<tr><td align="center">
<table role="presentation" class="sheet" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid ${c.line};border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:${c.ink};line-height:1.5;text-align:left">
<tr><td class="pad" style="background:${c.ink};padding:20px 28px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="vertical-align:middle"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:34px;height:34px;border:2px solid ${c.lime};border-radius:50%;text-align:center;vertical-align:middle;color:${c.lime};font-size:12px;font-weight:700">NC</td>
<td style="padding-left:12px;vertical-align:middle"><div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:700;letter-spacing:.04em;line-height:1;color:#ffffff">NDAHI</div><div style="font-size:9px;letter-spacing:.32em;margin-top:4px;color:${c.lime}">CONNECT</div></td>
</tr></table></td>
<td align="right" style="vertical-align:middle"><h1 style="margin:0;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:${c.onInk}">Payment receipt</h1></td>
</tr></table>
</td></tr>
<tr><td class="pad" style="padding:28px 28px 6px">
<div style="${label}">Amount paid</div>
<div class="amount" style="font-size:36px;font-weight:700;letter-spacing:.02em;margin:4px 0 12px">${h(d.amount)}</div>
<span style="display:inline-block;background:${c.lime};color:${c.ink};font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px">Paid</span>
<span style="font-size:14px;color:${c.muted};margin-left:8px">${h(d.paidAt)}</span>
</td></tr>
<tr><td class="pad" style="padding:18px 28px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${c.card};border:1px solid ${c.line};border-radius:12px"><tr><td style="padding:18px 20px">
<div style="${label}">Package</div>
<div style="font-size:22px;font-weight:700;margin:2px 0 8px">${h(d.plan)}</div>
<table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse">
${row("Data", d.data)}${row("Validity", d.validity)}${row("Devices", d.devices, !d.speed)}${d.speed ? row("Speed", d.speed, true) : ""}
</table>
</td></tr></table>
</td></tr>
<tr><td class="pad" style="padding:8px 28px 0">
<table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse">
<caption style="text-align:left;padding:10px 0 2px;${label}">Payment details</caption>
${row("Receipt number", receipt.number)}${row("Billed to", receipt.customerName || "Customer")}${row("Paid on", d.paidAt)}${row("Payment method", d.method)}${row("Payment number", receipt.payerPhone || "Not recorded")}${row("Provider reference", d.reference)}${d.fee ? `${row("Package price", d.price)}${row(d.feeName, d.fee)}` : ""}
<tr><th scope="row" style="text-align:left;padding:14px 12px 4px 0;border-top:2px solid ${c.ink};font-size:15px">Total paid</th><td style="text-align:right;padding:14px 0 4px;border-top:2px solid ${c.ink};font-size:18px;font-weight:700">${h(d.amount)}</td></tr>
</table>
</td></tr>
<tr><td class="pad" style="padding:18px 28px 24px;font-size:13px;color:${c.muted}">
<p style="margin:0 0 10px">${h(feeNote(d))} Your dashboard shows current access and any refund.</p>
<p class="screen-only" style="margin:0">Keep the attached PDF for your records. You can also view or download your receipt from Payment history.</p>
</td></tr>
<tr><td class="pad" style="background:${c.card};border-top:1px solid ${c.line};padding:14px 28px;font-size:12px;color:${c.muted}">NDAHI Connect · Managed public Wi-Fi${receipt.policyVersion ? ` · Billing rules ${h(receipt.policyVersion)}` : ""}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

export const feeNote = (d) => d.fee
  ? "The total paid is the package price plus the fee your Mobile Money provider charged for this payment."
  : "Provider fees, if any, are shown separately by your payment provider. This receipt records the package payment.";

export function receiptText(receipt, { portalUrl } = {}) {
  const d = details(receipt);
  return [
    "NDAHI CONNECT: PAYMENT RECEIPT",
    "",
    `Amount paid: ${d.amount}`,
    ...(d.fee ? [`Package price: ${d.price}`, `${d.feeName}: ${d.fee}`] : []),
    `Paid on: ${d.paidAt}`,
    "",
    `Package: ${d.plan}`,
    `Data: ${d.data}`,
    `Validity: ${d.validity}`,
    `Devices: ${d.devices}`,
    ...(d.speed ? [`Speed: ${d.speed}`] : []),
    "",
    `Receipt number: ${receipt.number}`,
    `Billed to: ${receipt.customerName || "Customer"}`,
    `Payment method: ${d.method}`,
    `Payment number: ${receipt.payerPhone || "Not recorded"}`,
    `Provider reference: ${d.reference}`,
    "",
    feeNote(d),
    ...(portalUrl ? [`Download this receipt any time from ${portalUrl}/dashboard.`] : []),
  ].join("\n");
}
