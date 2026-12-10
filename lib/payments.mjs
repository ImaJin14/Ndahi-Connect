import { createHmac, randomUUID } from "node:crypto";
import { providerResultState } from "./payment-states.mjs";
import { PaymentOperation } from "@hachther/mesomb";
import { safeEqual } from "./security.mjs";
import { providerCharge } from "./payment-fees.mjs";
import { CARD, cardDetails, expectedCharge } from "./card-payments.mjs";

export class PaymentAdapter {
  async createPayment() { throw Error("createPayment is not configured"); }
  async verifyPayment() { throw Error("verifyPayment is not configured"); }
  async handleWebhook() { throw Error("handleWebhook is not configured"); }
  async refundPayment() { throw Error("refundPayment is not configured"); }
  async verifyRefund() { throw Error("verifyRefund is not configured"); }
}

export class MockPaymentAdapter extends PaymentAdapter {
  async verifyRefund(payment) { return { status: "completed", providerReference: payment.refund.providerReference }; }
  async createPayment(payment) {
    // A mock card payment has no card page: it is confirmed like any mock payment.
    return { providerReference: `mock-${randomUUID()}`, status: "pending", payment, ...(payment.network === CARD ? { authorizationMode: "redirect" } : {}) };
  }
  async verifyPayment(payment) { return { status: "paid", providerReference: payment.providerReference }; }
  async handleWebhook(payload) { return payload; }
  async refundPayment(payment) { return { status: "completed", providerReference: `refund-${payment.id}` }; }
}

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!response.ok || data.status === "error") {
    const error = Error(`Payment provider request failed (${response.status}): ${data.message || data.error || "unknown error"}`);
    error.httpStatus = response.status;
    error.providerMessage = String(data.message || data.error || "");
    throw error;
  }
  return data;
}

export class FlutterwavePaymentAdapter extends PaymentAdapter {
  constructor({ apiUrl = "https://api.flutterwave.com/v3", secretKey, secretHash }) {
    super();
    this.apiUrl = apiUrl.replace(/\/$/, "");
    this.secretKey = secretKey;
    this.secretHash = secretHash;
    if (!/^https:\/\//i.test(this.apiUrl)) throw Error("FLW_API_URL must use HTTPS");
  }
  configured() { return Boolean(this.secretKey && this.secretHash); }
  headers() {
    if (!this.configured()) throw Error("Flutterwave credentials are not configured");
    return { authorization: `Bearer ${this.secretKey}`, "content-type": "application/json", accept: "application/json" };
  }
  async settlementPage(page, { from, to } = {}) {
    const query = new URLSearchParams({ page: String(page), ...(from ? { from } : {}), ...(to ? { to } : {}) });
    return request(`${this.apiUrl}/settlements?${query}`, { method: "GET", headers: this.headers() });
  }
  // A card payment (lib/card-payments.mjs): Flutterwave's hosted card page
  // (Flutterwave Standard), card only. The card is entered on Flutterwave's page;
  // the charge is the total, price plus card fee. There is no transaction until
  // the customer pays, so the reference is ours (tx_ref) until it is verified.
  async createCardCheckout(payment) {
    const amount = expectedCharge(payment);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw Error("Card payment total unavailable");
    if (!/^https:\/\//i.test(payment.returnUrl || "") && !/^http:\/\/(?:localhost|127\.0\.0\.1)[:/]/i.test(payment.returnUrl || ""))
      throw Error("Card payment return address unavailable");
    const storePurchase = String(payment.id).startsWith("store-");
    const response = await request(`${this.apiUrl}/payments`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        tx_ref: payment.id,
        amount,
        currency: payment.currency,
        redirect_url: payment.returnUrl,
        payment_options: "card",
        customer: {
          email: payment.email,
          phonenumber: payment.payerPhone ? `237${payment.payerPhone}` : undefined,
          name: payment.customerName,
        },
        customizations: {
          title: "NDAHI Connect",
          description: storePurchase ? "NDAHI Connect store purchase" : "NDAHI Connect internet bundle",
        },
        meta: { paymentId: payment.id, planId: payment.planId || null },
      }),
    });
    const link = response.data?.link;
    if (!/^https:\/\//i.test(link || "")) throw Error("Flutterwave did not return a card payment page");
    return { providerReference: payment.id, status: "pending", authorizationMode: "redirect", checkoutUrl: link };
  }
  async createPayment(payment) {
    if (payment.network === CARD) return this.createCardCheckout(payment);
    const network = ({ mtn: "MTN", orange: "ORANGEMONEY" })[payment.network];
    if (!network) throw Error("Choose MTN Mobile Money or Orange Money");
    const response = await request(`${this.apiUrl}/charges?type=mobile_money_franco`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        amount: payment.amount,
        currency: payment.currency,
        phone_number: `237${payment.payerPhone}`,
        email: payment.email,
        tx_ref: payment.id,
        country: "CM",
        network,
        fullname: payment.customerName,
        client_ip: payment.clientIp,
        meta: { paymentId: payment.id, planId: payment.planId },
      }),
    });
    const data = response.data || {},
      authorization = response.meta?.authorization || data.meta?.authorization || {},
      providerReference = data.id ?? data.flw_ref;
    if (providerReference === undefined || providerReference === null) throw Error("Flutterwave did not return a transaction reference");
    return {
      providerReference: String(providerReference),
      status: data.status === "successful" ? "paid" : "pending",
      ...((data.expires_at || data.expiresAt) ? { requestExpiresAt: data.expires_at || data.expiresAt } : {}),
      authorizationMode: authorization.mode || "callback",
      checkoutUrl: authorization.redirect_url || authorization.redirect ||
        data.redirect_url,
    };
  }
  async verifyPayment(payment, transactionId = payment.providerReference) {
    const endpoint = /^\d+$/.test(String(transactionId || ""))
      ? `/transactions/${encodeURIComponent(transactionId)}/verify`
      : `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(payment.id)}`;
    let response;
    try { response = await request(`${this.apiUrl}${endpoint}`, { headers: this.headers() }); }
    catch (error) {
      // Looked up by our reference, a card payment Flutterwave has no transaction
      // for was never paid on its card page: no card was entered (#745). It is
      // told apart (PAYMENT_NOT_FOUND, as MeSomb's adapter says it) from an
      // outage, a timeout or a server error, which prove nothing.
      if (payment.network === CARD && endpoint.includes("verify_by_reference") && error.httpStatus >= 400 && error.httpStatus < 500 &&
        /no transaction (?:was )?found/i.test(error.providerMessage || ""))
        throw Object.assign(Error("Flutterwave has no transaction for this card payment"), { code: "PAYMENT_NOT_FOUND" });
      throw error;
    }
    const data = response.data || {}, card = payment.network === CARD;
    // A card payment must have been paid by card, on our page's terms.
    const status = card && data.status === "successful" && data.payment_type && data.payment_type !== "card" ? "unconfirmed"
      : data.status === "successful" ? "paid" : ["failed", "cancelled", "canceled", "expired"].includes(data.status) ? "failed" : "pending";
    return {
      status,
      requestExpired: requestExpired(data.status),
      failureCode: card ? (["failed", "cancelled", "canceled"].includes(data.status) ? "card_declined" : null) : providerFailureCode(data),
      // The card that paid, or the one the bank declined (PhonePaymentFailed reason=cardDeclined names it).
      ...(card && ["paid", "failed"].includes(status) && cardDetails(data) ? { card: cardDetails(data) } : {}),
      // A card is charged the quoted total; Flutterwave's amount confirms the fee charged.
      ...(card && status === "paid" && Number.isFinite(payment.fee) && Number(data.amount) === expectedCharge(payment)
        ? { providerFee: payment.fee, providerTotal: Number(data.amount) } : {}),
      ...((data.expires_at || data.expiresAt) ? { requestExpiresAt: data.expires_at || data.expiresAt } : {}),
      providerReference: String(data.id ?? transactionId),
      transactionReference: data.tx_ref,
      amount: Number(data.amount),
      currency: data.currency,
      raw: data,
    };
  }
  // Flutterwave signs a webhook one of two ways, depending on the dashboard's
  // webhook version: `flutterwave-signature`, an HMAC-SHA256 (base64) of the raw
  // body keyed with the secret hash, or `verif-hash`, the secret hash itself.
  // Either authenticates the sender; the payment is still verified with
  // Flutterwave's API before anything is provisioned.
  async handleWebhook(raw, signature, verifHash) {
    if (!this.secretHash || (!signature && !verifHash)) throw Error("Invalid webhook signature");
    const expected = createHmac("sha256", this.secretHash).update(raw).digest("base64");
    const signed = signature ? safeEqual(expected, String(signature)) : safeEqual(this.secretHash, String(verifHash));
    if (!signed) throw Error("Invalid webhook signature");
    const event = JSON.parse(raw), data = event.data || {};
    return { eventId: event.id, type: event.type || event.event, paymentId: data.tx_ref || data.reference, transactionId: data.id };
  }
  async refundPayment(payment) {
    if (!/^\d+$/.test(String(payment.providerReference || ""))) throw Error("Invalid Flutterwave transaction ID");
    const response = await request(`${this.apiUrl}/transactions/${encodeURIComponent(payment.providerReference)}/refund`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ amount: payment.amount, comments: `NDAHI refund ${payment.id}` }),
    });
    return flutterwaveRefund(response.data || {});
  }
  async verifyRefund(payment) {
    const id = payment.refund?.providerReference;
    if (!/^\d+$/.test(String(id || ""))) throw Error("Refund reference unavailable");
    const response = await request(`${this.apiUrl}/refunds/${encodeURIComponent(id)}`, { headers: this.headers() });
    const data = response.data || {};
    if (String(data.id) !== String(id) || String(data.tx_id ?? data.TransactionId) !== String(payment.providerReference) ||
      Number(data.amount_refunded ?? data.AmountRefunded) !== payment.amount) throw Error("Refund details mismatch");
    return flutterwaveRefund(data);
  }

}

export function flutterwaveRefund(data) {
  let meta = data.meta || {};
  if (typeof meta === "string") { try { meta = JSON.parse(meta); } catch { meta = {}; } }
  const status = String(data.status || "").toLowerCase();
  return {
    status: status === "failed" || meta.disburse_status === "failed" ? "failed"
      : ["completed-momo", "completed-bank-transfer", "completed-mpgs", "completed-offline", "completed-preauth"].includes(status) ? "completed" : "pending",
    providerReference: data.id == null ? undefined : String(data.id),
  };
}

const requestExpired = (value) => ["EXPIRED", "TIMEOUT", "TIMED_OUT"].includes(String(value || "").toUpperCase());
// Why a provider-confirmed failure happened, for the customer's failure screen.
// Only unambiguous provider wording becomes a reason; anything else is null and
// is shown as a plain "not approved", never a guessed cause.
// Providers also answer with a machine code (MeSomb: subscriber-insufficient-balance,
// INSUFFICIENT_FUNDS_INITIATOR, CUSTOMER_BALANCE_INVALID), so the code is read as well.
const failureFields = ["processor_response", "message", "reason", "status_message", "narration", "detail", "error", "code"];
export function providerFailureCode(raw) {
  const text = failureFields.map((key) => raw?.[key]).filter((value) => typeof value === "string").join(" ").replace(/[_-]+/g, " ");
  // MeSomb's catch-all ("it can be: insufficient fund, timeout, wrong secret code...") names no single cause.
  if (/subscriber internal error|it can be\s*:/i.test(text)) return null;
  // The operator's combined answer: a low balance, or a limit on either account.
  // The customer is told to check the balance, never that it is too low.
  if (/customer balance invalid|low balance or payee limit|balance is low,? or\b/i.test(text)) return "check_balance";
  if (/insufficient|not enough (?:money|funds|balance)|low balance|solde insuffisant/i.test(text)) return "low_balance";
  if (/not (?:registered|subscribed) (?:for|to|on) (?:mobile money|momo|orange money)|no (?:mobile money|momo|orange money) account|wrong (?:network|operator)|(?:network|operator) mismatch/i.test(text)) return "wrong_network";
  return null;
}
// A request the operator refused because of the payer's balance was never created.
// The error carries that answer (error.refusal) so bundle checkout can close the
// payment as a confirmed failure with no money taken. Every other refusal, and
// every other caller, still sees an ordinary error and treats it as uncertain.
const withBalanceRefusal = (error, raw) => {
  const failureCode = providerFailureCode(raw);
  if (["low_balance", "check_balance"].includes(failureCode)) error.refusal = { failureCode, failureState: "insufficient_funds" };
  return error;
};
// Only MeSomb's own "SUCCESS" confirms a payment (#432). Another success word is
// "unconfirmed": never provisioned, and held for reconciliation.
const mesombStatus = (value) => {
  const status = String(value || "").toUpperCase();
  if (status === "SUCCESS") return "paid";
  if (["SUCCESSFUL", "SUCCEEDED"].includes(status)) return "unconfirmed";
  if (["FAIL", "FAILED", "FAILURE", "CANCELLED", "CANCELED", "EXPIRED", "TIMEOUT", "TIMED_OUT"].includes(status)) return "failed";
  if (["REFUNDED", "REFUND"].includes(status)) return "refunded";
  return "pending";
};

export class MeSombPaymentAdapter extends PaymentAdapter {
  constructor({ applicationKey, accessKey, secretKey, webhookSecret, client }) {
    super();
    this.applicationKey = applicationKey;
    this.accessKey = accessKey;
    this.secretKey = secretKey;
    this.webhookSecret = webhookSecret;
    this.client = client || (this.configured()
      ? new PaymentOperation({ applicationKey, accessKey, secretKey })
      : null);
  }
  configured() {
    return Boolean(this.applicationKey && this.accessKey && this.secretKey);
  }
  operation() {
    if (!this.client) throw Error("MeSomb credentials are not configured");
    return this.client;
  }
  async createPayment(payment) {
    const service = ({ mtn: "MTN", orange: "ORANGE" })[payment.network];
    if (!service) throw Error("Choose MTN Mobile Money or Orange Money");
    const storePurchase = String(payment.id).startsWith("store-"),
      message = `NDAHI Connect - ${storePurchase ? "Store purchase" : "Internet bundle payment"}`,
      names = String(payment.customerName || "Customer").trim().split(/\s+/),
      firstName = names.shift() || "Customer",
      lastName = names.join(" ") || firstName;
    let response;
    try {
      response = await this.operation().makeCollect({
        amount: payment.amount,
        payer: payment.payerPhone,
        service,
        country: "CM",
        currency: payment.currency,
        fees: false,
        mode: "asynchronous",
        trxID: payment.id,
        customer: {
          ...(payment.email ? { email: payment.email } : {}),
          firstName,
          lastName,
          country: "CM",
        },
        extra: {
          reference: payment.id,
          message,
          description: storePurchase ? "NDAHI Connect store purchase" : `NDAHI Connect ${payment.planId} package`,
        },
      });
    } catch (error) {
      // HTTP 400 with a balance code is MeSomb's final answer to this request.
      throw error?.name === "InvalidClientRequestError"
        ? withBalanceRefusal(error, { code: error.code, message: error.message }) : error;
    }
    const transaction = response.transaction,
      providerReference = transaction?.pk || response.reference || payment.id;
    if (!response.isOperationSuccess?.() && response.success !== true) {
      const error = Error(response.message || "MeSomb rejected the payment request");
      // The same answer can arrive as a failed operation instead of an HTTP error.
      throw mesombStatus(transaction?.status || response.status) === "failed"
        ? withBalanceRefusal(error, { message: response.message, detail: transaction?.message, code: response.code }) : error;
    }
    return {
      providerReference: String(providerReference),
      // The fee MeSomb took on top of the price (`fees: false`). Only a successful
      // transaction's fee is final; a pending one may not carry it yet (#297).
      ...(response.isTransactionSuccess?.() ? providerCharge(transaction?.getData?.() || transaction, payment.amount) : {}),
      status: response.isTransactionSuccess?.()
        ? "paid"
        : mesombStatus(transaction?.status || response.status),
      ...((transaction?.getData?.()?.expires_at || transaction?.expires_at || transaction?.expiresAt || response.expires_at) ?
        { requestExpiresAt: transaction?.getData?.()?.expires_at || transaction?.expires_at || transaction?.expiresAt || response.expires_at } : {}),
      authorizationMode: response.redirect ? "redirect" : "mobile_money_prompt",
      checkoutUrl: response.redirect || undefined,
    };
  }
  async verifyPayment(payment) {
    const transactions = await this.operation().checkTransactions(
      [payment.id],
      "EXTERNAL",
    );
    const transaction = transactions?.[0];
    if (!transaction) throw Object.assign(Error("MeSomb transaction was not found"), { code: "PAYMENT_NOT_FOUND" });
    const raw = transaction.getData?.() || transaction;
    return {
      status: mesombStatus(transaction.status || raw.status),
      requestExpired: requestExpired(transaction.status || raw.status),
      failureCode: providerFailureCode({ ...raw, ...(typeof transaction.message === "string" ? { message: transaction.message } : {}) }),
      // One of the normalized states (lib/payment-states.mjs, #433).
      failureState: providerResultState({ ...raw, ...(typeof transaction.message === "string" ? { message: transaction.message } : {}) }),
      requestExpiresAt: raw.expires_at || raw.expiresAt,
      providerReference: String(transaction.pk || raw.pk || payment.providerReference),
      transactionReference: payment.id,
      amount: Number(transaction.amount ?? raw.amount),
      currency: transaction.currency || raw.currency,
      // MeSomb's own word, kept with a reconciliation record.
      providerStatus: String(transaction.status || raw.status || "").toUpperCase() || null,
      ...(mesombStatus(transaction.status || raw.status) === "paid" ? providerCharge(raw, Number(transaction.amount ?? raw.amount)) : {}),
      raw,
    };
  }
  async handleWebhook(raw, signatureHeader, now = Date.now()) {
    if (!this.webhookSecret || !signatureHeader) {
      throw Error("Invalid webhook signature");
    }
    const parts = Object.fromEntries(String(signatureHeader).split(",").map((part) => {
        const index = part.indexOf("=");
        return [part.slice(0, index).trim(), part.slice(index + 1).trim()];
      })),
      timestamp = Number(parts.t),
      signature = parts.v1;
    if (!Number.isFinite(timestamp) || !/^[a-f0-9]{64}$/i.test(signature || "")) {
      throw Error("Invalid webhook signature");
    }
    if (Math.abs(Math.floor(now / 1000) - timestamp) > 300) {
      throw Error("Webhook timestamp is outside the allowed tolerance");
    }
    const expected = createHmac("sha256", this.webhookSecret)
      .update(`${timestamp}.${raw}`, "utf8").digest("hex");
    if (!safeEqual(expected, signature.toLowerCase())) {
      throw Error("Invalid webhook signature");
    }
    const event = JSON.parse(raw), object = event.data?.object || event.transaction || {};
    return {
      eventId: event.id,
      type: event.event_type || event.type,
      paymentId: object.reference || object.trxID || object.trx_id || event.reference,
      transactionId: object.id || object.pk,
    };
  }
  async refundPayment(payment) {
    const response = await this.operation().refundTransaction(
      payment.providerReference,
      { amount: payment.amount, currency: payment.currency },
    );
    return {
      status: response.isTransactionSuccess?.() ? "completed" : mesombStatus(response.transaction?.status || response.status) === "failed" ? "failed" : "pending",
      providerReference: response.transaction?.pk || response.reference,
    };
  }
  async verifyRefund(payment) {
    const id = payment.refund?.providerReference;
    if (!id) throw Error("Refund reference unavailable");
    const [transaction] = await this.operation().checkTransactions([id], "MESOMB");
    const raw = transaction?.getData?.() || transaction;
    if (!raw || String(raw.pk) !== String(id) || Number(raw.amount) !== payment.amount ||
      raw.currency !== payment.currency) throw Error("Refund details mismatch");
    const status = mesombStatus(raw.status);
    return { status: ["paid", "refunded"].includes(status) ? "completed" : status === "failed" ? "failed" : "pending", providerReference: id };
  }

}

export function paymentAdapters(env = process.env) {
  return {
    mock: new MockPaymentAdapter(),
    flutterwave: new FlutterwavePaymentAdapter({ apiUrl: env.FLW_API_URL, secretKey: env.FLW_SECRET_KEY, secretHash: env.FLW_SECRET_HASH }),
    mesomb: new MeSombPaymentAdapter({
      applicationKey: env.MESOMB_APPLICATION_KEY,
      accessKey: env.MESOMB_ACCESS_KEY,
      secretKey: env.MESOMB_SECRET_KEY,
      webhookSecret: env.MESOMB_WEBHOOK_SECRET,
    }),
  };
}
