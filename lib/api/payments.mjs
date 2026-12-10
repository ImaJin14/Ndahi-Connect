import { homeEnabled, currentHome } from "../home.mjs";
import { cheaperBundle, shortCodes, activationState } from "../payment-states.mjs";
import { body, json, ip } from "./http.mjs";
import { phoneOk, phone, findPlan, ensureState, audit, sec } from "./state.mjs";
import { RECIPIENT_LOOKUPS_PER_HOUR, giftView, recipientCase } from "../gift-purchase.mjs";
import { voucherQrUrl } from "../voucher-qr.mjs";
import QRCode from "qrcode";
import { paymentView, ensureReceipt, checkoutTiming, checkoutKeyActive, checkoutOutcomeReadable, outcomeView, blocksNewCheckout, cardStillChecking, closeCardCheckout, markCardChecking } from "../billing.mjs";
import { receiptView } from "../receipt.mjs";
import { receiptPdf, receiptFilename } from "../receipt-pdf.mjs";
import { reservePurchase } from "../domain/purchases.mjs";
import { paymentFeeRules } from "../payment-fees.mjs";
import { enqueuePaymentWebhook } from "../payment-webhooks.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { correlation } from "../correlation.mjs";
import { safeEqual } from "../security.mjs";
import { normalizeEmail, validEmail } from "../email-state.mjs";
import { normalCode } from "../referrals.mjs";
import { CARD, providerForNetwork, acceptedNetworks, cardPaymentsEnabled, cardReturnUrl } from "../card-payments.mjs";
import { cardPassSettings } from "../card-payment-pass.mjs";
import { cardPassCommandId, endCardPass } from "../card-pass-state.mjs";
export function createPaymentRoutes({
  store,
  env,
  paymentProviders,
  mutate,
  auth,
  refreshCustomerSession,
  clock,
  billing,
  complete,
  deliverVoucherEmail,
  pays,
  webhookProcessor,
  storeCommerce,
  customerScope,
  sessionScope,
  logger,
  coverage,
  readState,
  sessionRows,
  targetedReads,
  router,
}) {
  // What starting a payment reads (#677): never another customer's rows. A new
  // payment goes first among the payments and a new referral last among the
  // referrals, as on the whole state (lib/store-selection.mjs).
  const purchaseLoad = (req, i, accountPurchase) => {
    const numbers = [...new Set([accountPurchase ? null : phone(i.phone), accountPurchase && i.action === "gift" ? phone(i.recipientPhone) : null].filter(Boolean))];
    const code = !accountPurchase && i.referralCode ? normalCode(i.referralCode) : "";
    const ids = (s) => s.customers.map((c) => c.id);
    return [
      { rows: { ...(accountPurchase ? sessionRows(req) : {}), customers: { phone: numbers }, events: { id: [] }, bundles: true },
        settings: ["catalogue", "bundleOverrides", "networkSetup", "rewardsSettings"] },
      // The buyer's account by its session; a friend's code finds its owner.
      (s) => (accountPurchase ? { rows: { customers: { id: s.dashboardSessions.map((x) => x.customerId) } } } : code ? { rows: { customers: { referralCode: [code] } } } : null),
      (s) => ({ rows: { vouchers: { customerId: ids(s) }, payments: { customerId: ids(s) }, homeConnections: { customerId: ids(s) }, referrals: { friendId: ids(s) } } }),
    ];
  };
  // Receipts expose payment IDs. Guest access requires the browser's private
  // checkout key while it is still active; an ID alone must never disclose that
  // key or an activation code.
  const keyActive = (s, payment) => checkoutKeyActive(payment,
    s.customers.find((c) => c.id === payment.customerId), clock(), checkoutTiming(env));
  const canReadStatus = (req, payment, session, s) => Boolean(payment && (
    session?.customerId === payment.customerId ||
    (typeof payment.requestKey === "string" && payment.requestKey &&
      typeof req.headers?.["x-checkout-key"] === "string" &&
      safeEqual(req.headers["x-checkout-key"], payment.requestKey) &&
      (keyActive(s, payment) || checkoutOutcomeReadable(payment, clock())))
  ));
  return async function (req, res, url) {
    // Who a gift is for (#255): the buyer learns only which case applies (and,
    // for a running bundle, the day it ends), a limited number of times an hour.
    if (req.method === "POST" && url.pathname === "/api/account/gift/recipient") {
      const input = await body(req);
      return mutate((s) => {
        const a = auth(req, s, "dashboardSessions"), buyer = a && s.customers.find((c) => c.id === a.customerId);
        if (!buyer) return json(res, 401, { error: "Customer session expired." });
        const number = phone(input.phone);
        if (!phoneOk(number)) return json(res, 400, { error: "Enter their Cameroon phone number." });
        const since = +clock() - 36e5;
        if (s.securityEvents.filter((e) => e.type === "gift.recipient_lookup" && e.meta?.customerId === buyer.id && Date.parse(e.at) > since).length >= RECIPIENT_LOOKUPS_PER_HOUR)
          return json(res, 429, { code: "LOOKUP_LIMIT", error: "Too many numbers checked. Try again in an hour." });
        sec(s, "gift.recipient_lookup", req, { customerId: buyer.id });
        refreshCustomerSession(req, res, a);
        return json(res, 200, recipientCase(s, buyer, number, clock()));
      // The buyer, the recipient's number, both their bundles and payments, the
      // bundles on sale and the capped security log (#283 step 5).
      }, { res, ...sessionScope(req), load: [
        // Of the logs, only the lookups the hourly limit counts.
        { rows: { ...sessionRows(req), customers: { phone: [phone(input.phone)] }, securityEvents: { type: ["gift.recipient_lookup"] }, events: { id: [] }, bundles: true }, settings: ["catalogue", "networkSetup"] },
        (s) => ({ rows: { customers: { id: s.dashboardSessions.map((x) => x.customerId) } } }),
        (s) => ({ rows: { vouchers: { customerId: s.customers.map((c) => c.id) }, payments: { customerId: s.customers.map((c) => c.id) } } }),
      ] });
    }
    if (req.method === "POST" && url.pathname === "/api/purchase/recover") {
      // Current portals keep only the random key on the device, never contact details.
      // Older portals also send the phone number, which must then match.
      const input = await body(req), key = typeof input.requestKey === "string" ? input.requestKey : "",
        byPhone = input.phone !== undefined;
      if (!key || (byPhone ? !phoneOk(input.phone) : key.length < 32))
        return json(res, 400, { error: "Saved checkout details are required." });
      const find = (s) => {
        const matches = s.payments.filter((p) => p.requestKey === key &&
          (!byPhone || (p.guestCheckoutDetails?.phone || p.payerPhone) === phone(input.phone)));
        return matches.length === 1 && (keyActive(s, matches[0]) || checkoutOutcomeReadable(matches[0], clock())) ? matches[0] : null;
      };
      // The payments this key names, their customers (whether the key is still
      // active) and the catalogue (a cheaper bundle after a failure, #409).
      const recoverState = () => readState([{ rows: { payments: { requestKey: [key] }, bundles: true }, settings: ["catalogue"] },
        (s) => ({ rows: { customers: { id: s.payments.map((p) => p.customerId) } } })]);
      const saved = find(await recoverState());
      const unavailable = { error: "Saved checkout access is unavailable or expired. Sign in to review payments or contact support if money was deducted." };
      if (!saved) return json(res, 404, unavailable);
      // A checkout resumed after its window reports as closed, so the customer can start again.
      await billing.expireCheckout(saved.id);
      const s = await recoverState(), p = find(s);
      if (!p) return json(res, 404, unavailable);
      res.setHeader("cache-control", "no-store");
      const recoveredView = paymentView(p, { timing: checkoutTiming(env), now: clock() });
      // The failure screen's extras (#409), as the status gives them.
      const cheaper = recoveredView.state === "insufficient_funds" ? cheaperBundle(s, p, paymentFeeRules(env)) : null;
      return json(res, 200, {
        payment: keyActive(s, p) ? recoveredView : outcomeView(recoveredView),
        shortCodes: shortCodes(env),
        ...(cheaper ? { cheaperBundle: cheaper } : {}),
        checkout: {
          mode: p.provider === "mock" ? "mock" : "live",
          provider: p.provider,
          url: p.checkoutUrl,
        },
        // Only echo details supplied for this guest checkout. Older records do
        // not establish where their name/email came from, so leave them blank.
        // A closed checkout's key reads only the outcome, not the guest's details.
        details: !keyActive(s, p) ? { name: "", phone: "", email: "", network: p.network || null }
          : p.guestCheckoutDetails
          ? { name: p.guestCheckoutDetails.name, phone: p.guestCheckoutDetails.phone, email: p.guestCheckoutDetails.email, network: p.guestCheckoutDetails.network }
          : { name: "", phone: p.payerPhone || "", email: "", network: p.network || null },
      });
    }
    if (
      req.method === "POST" &&
      ["/api/purchase", "/api/account/plan/purchase"].includes(url.pathname)
    ) {
      // Recovery and payment completion stay reachable after a network change.
      // Check before reserving a purchase or contacting the payment provider.
      const i = await body(req);
      const accountPurchase = url.pathname.startsWith("/api/account/");
      // The session, its customer and their Home router link (currentHome).
      const homeState = homeEnabled(env) && accountPurchase
        ? await readState([{ rows: sessionRows(req) },
          (s) => ({ rows: { customers: { id: s.dashboardSessions.map((x) => x.customerId) }, homeConnections: { customerId: s.dashboardSessions.map((x) => x.customerId) } } })])
        : null;
      const homeSession = homeState && auth(req, homeState, "dashboardSessions");
      const homeCustomer = homeSession && homeState.customers.find(c => c.id === homeSession.customerId);
      const remoteHomeRenewal = homeCustomer && currentHome(homeState, homeCustomer.id) &&
        (i.accessMode || homeCustomer.accessModeIntent) === "home";
      if (!remoteHomeRenewal && !coverage(req, res)) return;
      // Off NDAHI Wi-Fi, a registered home router allows renewing Home WISP only (checked with the plan).
      const coverageAllowed = !remoteHomeRenewal || !coverage.access || coverage.access(req).allowed;
      if (
        (!accountPurchase && !phoneOk(i.phone)) ||
        (normalizeEmail(i.email) && !validEmail(normalizeEmail(i.email)))
      ) {
        return json(res, 400, {
          error: "Enter a valid Cameroon phone number. Email is optional; if supplied, enter a valid address.",
        });
      }
      // A card goes to Flutterwave's card page; Mobile Money to PAYMENT_MODE's provider.
      if (i.network === CARD && !cardPaymentsEnabled(env))
        return json(res, 409, { code: "CARD_PAYMENTS_UNAVAILABLE", error: "Card payments aren't available right now. Pay with MTN MoMo or Orange Money." });
      const provider = providerForNetwork(i.network, env);
      if (!paymentProviders.includes(provider)) {
        return json(res, 503, {
          error: `${provider === "mesomb" ? "MeSomb" : "Flutterwave"} payments are not configured on the API service.`,
          code: "PAYMENT_PROVIDER_NOT_CONFIGURED",
          operational: false,
        });
      }
      if ((provider !== "mock" || i.network === CARD) && !acceptedNetworks(env).includes(i.network))
        return json(res, 400, { error: cardPaymentsEnabled(env) ? "Choose MTN Mobile Money, Orange Money or Card." : "Choose MTN Mobile Money or Orange Money." });
      // Where Flutterwave's card page sends the customer back: one of our own sites only.
      const returnUrl = i.network === CARD ? cardReturnUrl(i.returnUrl, env) : undefined;
      if (i.network === CARD && !returnUrl) return json(res, 503, { code: "CARD_PAYMENTS_UNAVAILABLE", error: "Card payments aren't available right now. Pay with MTN MoMo or Orange Money." });
      // A retry refreshes the previous request's provider state before deciding
      // whether it still blocks. This is a bounded read, never a second charge.
      // The buyer (by session or phone) and their payments.
      const snapshot = await readState([
          { rows: accountPurchase ? sessionRows(req) : { customers: { phone: [phone(i.phone)] } } },
          (s) => accountPurchase ? { rows: { customers: { id: s.dashboardSessions.map((x) => x.customerId) } } } : null,
          (s) => ({ rows: { payments: { customerId: s.customers.map((c) => c.id) } } })]),
        owner = accountPurchase && auth(req, snapshot, "dashboardSessions");
      const customer = snapshot.customers.find((c) => accountPurchase ? c.id === owner?.customerId : c.phone === phone(i.phone));
      if (customer && customer.status !== "suspended" && !customer.suspended) {
        // A card payment still being checked (#745) is asked again too before a new card payment is refused.
        const previous = snapshot.payments.find((p) => p.customerId === customer.id && (blocksNewCheckout(p, clock(), checkoutTiming(env)) ||
          (i.network === CARD && cardStillChecking(p, clock()))));
        if (previous) await billing.recheckPayment(previous.id, { checkoutRetry: true });
      }
      let reservedId;
      await mutate(
        (s) => {
          reservedId = undefined;
          const session = accountPurchase && auth(req, s, "dashboardSessions");
          if (accountPurchase && !session) return json(res, 401, { error: "Customer session expired." });
          if (session) refreshCustomerSession(req, res, session);
          const outcome = reservePurchase(s, i, {
            clock,
            provider,
            homeEnabled: homeEnabled(env),
            remoteHomeRenewal: Boolean(remoteHomeRenewal && !coverageAllowed),
            paymentMode: env.PAYMENT_MODE || "mock",
            ...checkoutTiming(env),
            requester: { ip: ip(req) },
            correlationId: correlation().correlationId,
            feeRules: paymentFeeRules(env),
            ...(returnUrl ? { returnUrl } : {}),
            ...(session ? { accountCustomerId: session.customerId } : {}),
          });
          if (!outcome.payment) return json(res, outcome.status, outcome.body);
          reservedId = outcome.payment.id;
        },
        // The buyer (by session or number), a gift's recipient and a referral
        // code's owner; their bundles, payments, Home router link and referral;
        // the bundles on sale and the programme's rules (#677).
        { res, ...(accountPurchase ? sessionScope(req) : { scope: customerScope(i.phone) }), ...(targetedReads ? { load: purchaseLoad(req, i, accountPurchase) } : {}) },
      );
      if (!reservedId) return;
      logger.info("payment.created", { paymentId: reservedId, provider });
      await billing.startPayment(reservedId);
      const p = (await readState([{ rows: { payments: { id: [reservedId] } } }])).payments.find((p) => p.id === reservedId);
      return json(res, 201, {
        payment: paymentView(p, { timing: checkoutTiming(env), now: clock() }),
        checkout: {
          mode: env.PAYMENT_MODE || "mock",
          provider: p.provider,
          url: p.checkoutUrl,
          authorizationMode: p.authorizationMode,
          message:
            p.creationState === "uncertain"
              ? "Recheck this payment before paying again."
              : p.creationState === "refused"
                ? p.failureReason
                : p.network === CARD ? "Finish paying on Flutterwave's secure card page."
                : "Approve the payment request on your phone.",
        },
      });
    }
    // Back from Flutterwave's card page with the page closed or cancelled
    // (lib/card-payments.mjs). The provider is asked first (#745). "Not charged"
    // only when Flutterwave confirms it: the payment failed or was cancelled, it
    // has no transaction (no card was entered), or the checkout never reached
    // the customer. An unknown answer keeps the payment "still checking": it is
    // checked again by itself and blocks a second card payment meanwhile. Late
    // checks still honour a payment Flutterwave confirms afterwards.
    if (req.method === "POST" && ["/api/payments/card-return", "/api/account/payments/card-return"].includes(url.pathname)) {
      const accountPayment = url.pathname.startsWith("/api/account/"), input = await body(req),
        id = typeof input.paymentId === "string" ? input.paymentId.slice(0, 100) : "";
      if (input.status !== "cancelled") return json(res, 400, { error: "Unknown card page result." });
      const first = await readState([{ rows: { payments: { id: [id] }, ...sessionRows(req) } },
        (s) => ({ rows: { customers: { id: s.payments.map((p) => p.customerId) } } })]);
      const firstSession = auth(req, first, "dashboardSessions"), found = first.payments.find((p) => p.id === id);
      if (accountPayment && !firstSession) return json(res, 401, { error: "Customer session expired." });
      if (!found || found.network !== CARD || (accountPayment ? found.customerId !== firstSession.customerId : !canReadStatus(req, found, firstSession, first)))
        return json(res, 404, { error: "Payment not found." });
      let check = await billing.recheckPayment(id, { checkoutRetry: true });
      // Another check was just made or is finishing: ask once more before settling for "still checking".
      if (check?.outcome === "busy") {
        await new Promise((resolve) => setTimeout(resolve, 1100));
        check = await billing.recheckPayment(id, { checkoutRetry: true });
      }
      return mutate((s) => {
        const p = s.payments.find((p) => p.id === id);
        if (!p) return json(res, 404, { error: "Payment not found." });
        const now = clock(), open = !p.confirmedAt && !p.refund && !p.verificationHold && ["pending", "processing"].includes(p.status) && p.creationState !== "reserved";
        // The card page never reached the customer (no page was made), or Flutterwave has no transaction for it.
        const notCharged = check?.outcome === "not_found" || (!/^https:\/\//i.test(p.checkoutUrl || "") && ["uncertain", "refused", "rejected"].includes(p.creationState));
        if (open && notCharged && closeCardCheckout(s, p, now, checkoutTiming(env))) audit(s, "payment.card_page_closed", req, { paymentId: p.id });
        else if (open && markCardChecking(s, p, now, checkoutTiming(env))) audit(s, "payment.card_result_unknown", req, { paymentId: p.id, outcome: check?.outcome || "unavailable" });
        return json(res, 200, { payment: paymentView(p, { timing: checkoutTiming(env), now }) });
      }, { res, load: [{ rows: { payments: { id: [id] }, routerCommands: { id: [cardPassCommandId(id)] } } }] });
    }
    // The card payment pass (lib/card-payment-pass.mjs): on NDAHI Wi-Fi a device
    // reaches only the portal until a bundle is paid, so Flutterwave's card page
    // could not load. For an open card checkout, the router lets this device
    // out over HTTPS for a few minutes; it ends once the payment is decided.
    // A bundle or gift names its payment; a shop order (account only) its order.
    if (req.method === "POST" && ["/api/payments/card-pass", "/api/account/payments/card-pass"].includes(url.pathname)) {
      const accountPayment = url.pathname.startsWith("/api/account/"), input = await body(req), settings = cardPassSettings(env);
      const id = typeof input.paymentId === "string" ? input.paymentId.slice(0, 100) : "",
        orderId = accountPayment && typeof input.orderId === "string" ? input.orderId.slice(0, 100) : "";
      if (!cardPaymentsEnabled(env) || !settings.enabled || typeof router?.grantCardPass !== "function")
        return json(res, 409, { code: "CARD_PASS_OFF", error: "Card payments can't open on this Wi-Fi yet. Pay with Mobile Money instead." });
      // Only a device on NDAHI Wi-Fi needs (or may have) a pass.
      if (!coverage(req, res)) return;
      if (!id && !orderId) return json(res, 400, { error: "Choose the card payment." });
      const first = await readState([{ rows: { ...(orderId ? { storeOrders: { id: [orderId] } } : { payments: { id: [id] } }), ...sessionRows(req) } },
        (s) => ({ rows: { customers: { id: [...new Set([...(s.payments || []).map((p) => p.customerId), ...s.dashboardSessions.map((x) => x.customerId)])] } } })]);
      const session = auth(req, first, "dashboardSessions");
      if (accountPayment && !session) return json(res, 401, { error: "Customer session expired." });
      const order = orderId ? (first.storeOrders || []).find((o) => o.id === orderId && o.customerId === session.customerId) : null;
      const found = orderId ? order?.payment : first.payments.find((p) => p.id === id);
      if (!found || found.network !== CARD || (!orderId && (accountPayment ? found.customerId !== session.customerId : !canReadStatus(req, found, session, first))))
        return json(res, 404, { error: "Payment not found." });
      const open = (o, p) => (o ? o.status === "awaiting_payment" && p.status === "pending" && !p.confirmedAt
        : ["pending", "processing"].includes(p.status) && !p.confirmedAt && !p.checkoutClosedAt && Boolean(p.checkoutUrl));
      if (!open(order, found)) return json(res, 409, { code: "CARD_PASS_CLOSED", error: "This card payment is no longer open." });
      if (found.cardPass && found.cardPass.mac !== String(input.mac || "").toUpperCase())
        return json(res, 409, { code: "CARD_PASS_OTHER_DEVICE", error: "This card payment was opened on another device. Finish it there, or start a new payment here." });
      if (found.cardPass?.endedAt) return json(res, 409, { code: "CARD_PASS_ENDED", error: "This card payment's time on Wi-Fi has ended. Start a new payment." });
      let granted;
      try {
        granted = await router.grantCardPass({ paymentId: found.id, mac: String(input.mac || "").toUpperCase(), address: String(input.address || ""), minutes: settings.minutes });
      } catch (error) {
        const code = ["INVALID_CARD_PASS", "INVALID_WIFI_TARGET", "WIFI_TARGET_CHANGED", "CARD_PASS_UNAVAILABLE", "CARD_PASS_LIMIT", "CARD_PASS_ENDED"].includes(error?.code) ? error.code : "CARD_PASS_RETRY";
        logger?.warn?.("payment.card_pass_refused", { paymentId: found.id, code });
        return json(res, code === "CARD_PASS_RETRY" ? 503 : 409, { code, error: code === "CARD_PASS_RETRY" ? "The Wi-Fi couldn't open the card page. Try again." : error.message });
      }
      if (granted?.confirmed !== true || !["granted", "online"].includes(granted.outcome)) return json(res, 503, { code: "CARD_PASS_RETRY", error: "The Wi-Fi couldn't open the card page. Try again." });
      const mac = String(input.mac || "").toUpperCase(), now = clock();
      return mutate((s) => {
        const o = orderId ? s.storeOrders.find((x) => x.id === orderId) : null, p = orderId ? o?.payment : s.payments.find((x) => x.id === found.id);
        if (!p) return json(res, 404, { error: "Payment not found." });
        if (granted.outcome === "granted" && !p.cardPass) {
          p.cardPass = { mac, at: now.toISOString(), expiresAt: granted.expiresAt || new Date(+now + settings.minutes * 60000).toISOString() };
          audit(s, "payment.card_pass", req, { paymentId: p.id });
          if (o) o.version++;
        }
        // Decided meanwhile: the pass ends at once.
        if (!open(o, p)) endCardPass(s, p, clock);
        return json(res, 200, { pass: { outcome: granted.outcome, expiresAt: p.cardPass?.expiresAt || null } });
      }, { res, ...(orderId ? {} : { load: [{ rows: { payments: { id: [found.id] }, routerCommands: { id: [cardPassCommandId(found.id)] } } }] }) });
    }
    if (req.method === "POST" && /^\/api\/payments\/[^/]+\/confirm$/.test(url.pathname)) {
      if ((env.PAYMENT_MODE || "mock") !== "mock") {
        return json(res, 403, {
          error: "Production payments require a signed provider webhook.",
        });
      }
      const id = url.pathname.split("/")[3];
      return mutate((s) =>
        complete(
          s,
          s.payments.find((x) => x.id === id),
          null,
          res,
        ),
        { res },
      );
    }
    if (
      req.method === "GET" &&
      /^\/api\/(?:account\/)?payments\/[^/]+\/(?:status|receipt)$/.test(url.pathname)
    ) {
      const id = url.pathname.split("/").at(-2),
        accountPayment = url.pathname.startsWith("/api/account/"),
        receipt = url.pathname.endsWith("/receipt"),
        // The payment, the caller's session and the payment's customer decide access.
        state = targetedReads
          ? await readState([{ rows: { payments: { id: [id] }, ...sessionRows(req) } },
            (s) => ({ rows: { customers: { id: s.payments.map((p) => p.customerId) } } })])
          : ensureState(await store.snapshot()),
        session = auth(req, state, "dashboardSessions"),
        p = state.payments.find((p) => p.id === id);
      if ((accountPayment || receipt) && !session)
        return json(res, 401, { error: "Customer session expired." });
      if (!p || ((accountPayment || receipt) && p.customerId !== session.customerId) ||
        (!accountPayment && !receipt && !canReadStatus(req, p, session, state)))
        return json(res, 404, { error: "Payment not found." });
      if (receipt) {
        const snapshot = await mutate((s) => {
          const a = auth(req, s, "dashboardSessions");
          if (!a) { json(res, 401, { error: "Customer session expired." }); return null; }
          const payment = s.payments.find((p) => p.id === id && p.customerId === a.customerId);
          if (!payment) { json(res, 404, { error: "Payment not found." }); return null; }
          const record = ensureReceipt(payment, findPlan(s, payment.planId), s);
          if (!record) { json(res, 409, { error: "A receipt is available after confirmed payment." }); return null; }
          refreshCustomerSession(req, res, a);
          // The bundle's Wi-Fi state, beside the payment's (#369).
          const bundle = s.vouchers.find((v) => v.paymentId === payment.id);
          const activation = ["refunded", "refund-pending"].includes(payment.status) || bundle?.status === "revoked" ? { state: "none" }
            : bundle?.activatedAt ? { state: "active", at: bundle.activatedAt } : bundle?.status === "available" ? { state: "waiting" } : { state: "activating" };
          // Request a refund shows on the receipt of a paid payment with no refund asked for yet (#652).
          return structuredClone({ record, activation, refund: paymentView(payment, { timing: checkoutTiming(env), now: clock() }).refund, canRequestRefund: payment.status === "paid" && !payment.refund });
        // The customer's payments, the plans, the receipt numbering, and the bundle this payment bought (#678).
        }, { res, ...sessionScope(req, { own: ["payments"], rows: { bundles: true }, settings: ["receiptNumbers", "catalogue", "bundleOverrides"],
          then: [() => ({ rows: { vouchers: { paymentId: [id] } } })] }) });
        if (!snapshot) return;
        if (url.searchParams.get("format") === "json") {
          res.setHeader("cache-control", "no-store");
          return json(res, 200, { receipt: { ...receiptView(snapshot.record, snapshot.refund, snapshot.activation), canRequestRefund: snapshot.canRequestRefund === true } });
        }
        // Generate the PDF outside the state transaction so other customers can keep billing.
        const pdf = await receiptPdf(snapshot.record);
        res.writeHead(200, {
          "content-type": "application/pdf", "cache-control": "no-store",
          "content-disposition": `attachment; filename="${receiptFilename(snapshot.record)}"`,
          "content-length": pdf.length,
        });
        return res.end(pdf);
      }
      await billing.expireCheckout(id);
      await billing.recheckPayment(id);
      await billing.recheckRefund(id);
      // Polled every few seconds during checkout: the payment, its voucher, their
      // customers, the caller's session and the bundle catalogue are all it reads.
      const statusLoad = [
        { rows: { payments: { id: [id] }, vouchers: { paymentId: [id] }, ...sessionRows(req), bundles: true }, settings: ["catalogue"] },
        (s) => ({ rows: { customers: { id: [...s.payments.map((p) => p.customerId), ...s.vouchers.map((v) => v.customerId)] } } }),
      ];
      return mutate(async (s) => {
        const payment = s.payments.find((p) => p.id === id),
          a = auth(req, s, "dashboardSessions");
        if (accountPayment && !a) return json(res, 401, { error: "Customer session expired." });
        if (!payment || (accountPayment && payment.customerId !== a.customerId) ||
          (!accountPayment && !canReadStatus(req, payment, a, s)))
          return json(res, 404, { error: "Payment not found." });
        if (a?.customerId === payment.customerId) refreshCustomerSession(req, res, a);
        ensureReceipt(payment, findPlan(s, payment.planId), s);
        const voucher = payment.status === "paid" && s.vouchers.find((v) => v.paymentId === id);
        if (voucher && voucher.emailStatus !== "sent" && Number(voucher.emailAttempts || 0) < 5)
          await deliverVoucherEmail(s, voucher);
        // A closed checkout's key reads only the outcome (see checkoutOutcomeReadable).
        const view = paymentView(payment, { timing: checkoutTiming(env), now: clock() }),
          outcomeOnly = !accountPayment && a?.customerId !== payment.customerId && !keyActive(s, payment);
        // #433: Wi-Fi activation apart from the payment, the verified short
        // codes, and after insufficient funds a cheaper bundle with its total.
        const settled = s.vouchers.find((v) => v.paymentId === id);
        const cheaper = view.state === "insufficient_funds" ? cheaperBundle(s, payment, paymentFeeRules(env)) : null;
        return json(res, 200, {
          payment: outcomeOnly ? outcomeView(view) : view,
          activation: activationState(payment, settled),
          shortCodes: shortCodes(env),
          ...(cheaper ? { cheaperBundle: cheaper } : {}),
          // The friend's code, once the payment is paid, for the payer only (#633).
          ...(payment.status === "paid" && payment.referralOutcome && !outcomeOnly ? { referral: payment.referralOutcome } : {}),
          // The gift's QR opens its claim (or, in an account, connects with its code).
          ...(payment.gift && !outcomeOnly ? { gift: { ...giftView(payment), ...(voucher ? { qr: await QRCode.toDataURL(voucherQrUrl(voucher, s.customers.find((c) => c.id === voucher.customerId), env.CUSTOMER_APP_URL),
            { width: 240, margin: 2, errorCorrectionLevel: "M" }) } : {}) } } : {}),
          ...(voucher
            ? {
                access: { code: voucher.code },
                email: { status: voucher.emailStatus, sentAt: voucher.emailSentAt },
              }
            : {}),
        });
      }, targetedReads ? { res, load: statusLoad } : undefined);
    }
    if (
      req.method === "POST" &&
      ["/api/account/payments/refund", "/api/account/payments/receipt-email"].includes(url.pathname)
    ) {
      const input = await body(req);
      let paymentId;
      await mutate((s) => {
        const a = auth(req, s, "dashboardSessions");
        if (!a) return json(res, 401, { error: "Customer session expired." });
        const p = s.payments.find((p) => p.id === input.paymentId && p.customerId === a.customerId);
        if (!p) return json(res, 404, { error: "Payment not found." });
        if (!ensureReceipt(p, findPlan(s, p.planId), s))
          return json(res, 409, { error: "A confirmed payment is required." });
        if (url.pathname.endsWith("/refund")) {
          if (!["paid", "refunded", "refund-pending"].includes(p.status))
            return json(res, 409, { error: "This transaction is not eligible for a refund." });
          billing.requestRefund(p, input.reason);
          audit(s, "payment.refund_requested", req, { paymentId: p.id, customerId: a.customerId });
        }
        paymentId = p.id;
      });
      if (!paymentId) return;
      if (url.pathname.endsWith("/receipt-email")) await billing.sendReceipt(paymentId);
      const p = (await readState([{ rows: { payments: { id: [paymentId] } } }])).payments.find((p) => p.id === paymentId);
      return json(res, 200, { payment: paymentView(p, { timing: checkoutTiming(env), now: clock() }) });
    }
    if (
      req.method === "POST" &&
      ["/api/webhooks/flutterwave", "/api/webhooks/mesomb"].includes(url.pathname)
    ) {
      const provider = url.pathname.split("/").at(-1),
        raw = await body(req, true);
      let data;
      try {
        data = await pays[provider].handleWebhook(
          raw,
          req.headers[
            provider === "mesomb" ? "x-mesomb-webhook-signature" : "flutterwave-signature"
          ],
          provider === "flutterwave" ? req.headers["verif-hash"] : undefined,
        );
      } catch {
        return json(res, 401, { error: "Invalid webhook signature." });
      }
      if (await storeCommerce.webhook(provider, data)) return json(res, 200, { accepted: true });
      const queued = await enqueuePaymentWebhook(store, provider, data, raw, clock, { targeted: targetedReads });
      if (queued.body) return json(res, queued.status, queued.body);
      if (queued.status === "processed")
        return json(res, 200, { accepted: true, idempotent: true });
      if (queued.status === "dead_letter")
        return json(res, 200, { accepted: true, requiresReview: true });
      const response = await webhookProcessor.process(queued.id);
      return json(res, response.status, response.body);
    }
    return NOT_HANDLED;
  };
}
