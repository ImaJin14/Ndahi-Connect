import { consumeQrGrant, qrIdentityValid } from "../voucher-qr.mjs";
import { deviceKind } from "../device-kind.mjs";
import { sameSession, exactSession } from "../wifi-connection-admission.mjs";
import { deviceCapabilities } from "../device-capabilities.mjs";
import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { matchingProtocol, matchingStatus, pairingReference, setPairingReference, pairingReviewPath, pairingRequestId } from "../pairing-reference.mjs";
import { body, json, ip } from "./http.mjs";
import { issuePairingCode, customerForPairingCode, normalizePairingCode, pairingCodeLocked, recordWrongPairingCode } from "../pairing-code.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { deviceLoad, deviceLock } from "./device-load.mjs";
import { phone, sec, purchasedPlan, voucherPlan, audit } from "./state.mjs";
import { hashSecret, normalizeActivationCode, safeEqual } from "../security.mjs";
import { isMainController, mainRegistrationValid, routerRevision, deviceName } from "../device-identities.mjs";
import { pairingEnabled, pairingLifetimeMs, pairingCode, matchesPairingSecret, pairingView, pairingVoucher, pendingPairing } from "../wifi-pairing.mjs";
import { approvalPolicy, approvalAvailable, deviceGrant, deviceRevocation } from "../wifi-approval.mjs";
import { enqueueRouterCommand } from "../router-queue.mjs";
import { slotRefusal, waitingBundle, startWaitingBundle, occupiedSlots, isPersonalUnlimited, departedMain, pairingCodeConnects } from "../device-slots.mjs";
import { isHomeWisp, waitingHomeWisp, HOME_WISP_ROUTER_REQUIRED } from "../home-wisp.mjs";
import { wifiReadingMaxAgeMs, requestWifiRefresh, requestWifiDisconnect } from "../wifi-devices.mjs";
import { profileProofOptions, verifyProfileProof } from "../profile-proof.mjs";
import { voucherConnectEnabled, voucherConnectLocked, recordWrongVoucherCode, unassignedVoucher, holderFor, holderOnDevice, startForDevice, holderByKey, saveHolderToAccount } from "../voucher-code-connect.mjs";
import { isWaitingVoucher, waitingWindowOpen } from "../waiting-terms.mjs";
import { activeSubscription } from "../subscription-policy.mjs";

const voucherPath = "/api/wifi/pairing/voucher", savePath = "/api/account/device-management/voucher-save";
// What a code gets that is not this device's to use, and the guess limits (#684);
// the save route's code proof answers the same (#767).
const wrongCode = { code: "VOUCHER_CODE_WRONG", error: "That code didn't work. Check it on your slip; each code works once." },
  codesLocked = { code: "VOUCHER_CODE_LOCKED", error: "Too many wrong codes. Wait 15 minutes, then try again." };
const publicRoot = "/api/wifi/pairing", accountRoot = "/api/account/device-management/pairing", ownerConnect = "/api/account/device-management/connect";
const outcome = (status, body) => ({ status, body });
export function createWifiPairingRoutes({ mutate, auth, clock, coverage, router, routerProcessor, pepper, previousPepper, env,
  customerRpID, customerOrigin, pinThrottle, recordPinFailure, clearPinFailures, sessionRows, targetedReads }) {
  // Each transaction here works on one account (#681): `find` is how it is found.
  // It reads that account's rows and holds that account's lock.
  const loaded = (find, extra) => (targetedReads && find ? { load: deviceLoad(find, extra), ...deviceLock(find, extra) } : undefined);
  // A secret as it may be stored: hashed with the current pepper or the previous one.
  const secrets = (value) => [pepper, previousPepper].filter(Boolean).map((key) => hashSecret(String(value || ""), key));
  const available = (s) => pairingEnabled(s) && env.COVERAGE_ACCESS_ENABLED === "true" && env.NETWORK_QUEUE_ENABLED !== "false";
  const codeFor = (p) => {
    if (p.status !== "awaiting_code" || !p.codeNonce) return undefined;
    for (const key of [pepper, previousPepper].filter(Boolean)) {
      const code = pairingCode(p.id, p.codeNonce, key);
      if (safeEqual(p.codeHash || "", hashSecret(code, key))) return code;
    }
    return undefined;
  };
  // A main device the router has disconnected is released (device-slots.mjs): its browser can't approve meanwhile.
  const controller = (req, s, c) => deviceCapabilities(s, c?.id, clock()).mainDeviceSupported && c?.status !== "suspended" && !c?.suspended && isMainController(req, c, pepper, previousPepper) && c.wifiMainDevice.routerRevision === routerRevision(s) && !departedMain(s, c, clock());
  // What the owner's review shows (#370, canvas: PhonePairReview): the device's
  // kind, when it asked, and for Personal Unlimited the slots used once approved.
  const reviewFacts = (s, p) => {
    // Approving counts both the registered slots and the devices online (as approve does).
    const v = s.vouchers.find((x) => x.id === p.voucherId), taken = isPersonalUnlimited(v) ? occupiedSlots(s, v, clock()) : null;
    const online = (v?.wifiDevices || []).filter((d) => d.mac !== p.mac).length, holding = taken ? Math.max(taken.filter((mac) => mac !== p.mac).length, online) : 0;
    return { deviceKind: p.deviceKind || null, requestedAt: p.at || null,
      ...(taken ? { slotsAfterApproving: { used: Math.min(v.deviceSlots || 1, holding + 1), total: v.deviceSlots || 1 } } : {}) };
  };
  const view = (s, p) => {
    const c = s.customers.find((c) => c.id === p.customerId), main = c?.wifiMainDevice;
    // Connected is a historical operation result. Permit a browser completion
    // handoff only while its targeted confirmation is recent and still valid.
    const age = +clock() - Date.parse(p.updatedAt), v = p.status === "connected" && pairingVoucher(s, p, clock());
    const completionReady = Boolean(v && age >= -5000 && age <= wifiReadingMaxAgeMs && approvalAvailable(s) &&
      p.routerRevision === routerRevision(s) && deviceGrant(s, p.customerId, p.mac) && !deviceRevocation(s, p.customerId, p.mac) &&
      v.wifiDevices?.some((d) => d.mac === p.mac && d.address === p.target?.loginAddress && d.sessionId && d.startedAt) &&
      !s.routerCommands.some((command) => command.action === "disconnect_wifi_device" && command.device?.voucherId === v.id &&
        command.device.mac === p.mac && ["queued", "processing", "retry"].includes(command.status)));
    const capabilities = deviceCapabilities(s, p.customerId, clock());
    const switching = p.kind === "single_switch" && p.status === "connecting" && s.routerCommands.find(c => c.id === p.disconnectCommandId);
    const comparisonCode = capabilities.mainDeviceSupported && pairingReference(p, pepper, previousPepper);
    // Once approved, the device learns whose bundle it shares (#407, "This device
    // shares Amina's Personal Unlimited bundle"): the owner's first name and the plan.
    const shared = ["connecting", "connected"].includes(p.status) && s.vouchers.find((x) => x.id === p.voucherId);
    const sharedWith = shared ? { owner: String(c?.name || "").trim().split(/\s+/)[0] || null, plan: purchasedPlan(s, shared)?.name || null } : null;
    return { ...pairingView(p), ...(sharedWith ? { sharedWith } : {}), ...(switching && switching.status !== "processed" ? { connectionPhase: "disconnecting", message: "Waiting for the router to confirm the previous device is disconnected. Its slot remains occupied." } : {}), serverTime: clock().toISOString(), protocol: p.protocol || 2,
      ...(comparisonCode ? { comparisonCode, reviewUrl: new URL(pairingReviewPath(p.id), customerOrigin).href } : {}),
      ...(p.protocol === matchingProtocol && p.status === matchingStatus && !comparisonCode ? { referenceUnavailable: true } : {}),
      deviceCapabilities: capabilities,
      mainRequired: capabilities.mainDeviceSupported && (!main?.controllerHash || main.routerRevision !== routerRevision(s) || !matchesPairingSecret(c.pinHash, main.pinVersion, pepper, previousPepper) || departedMain(s, c, clock())),
      ...(p.status === "connected" ? { completionReady } : {}),
      ...(capabilities.mainDeviceSupported && ["bootstrap", "recovery"].includes(p.kind) ? { firstDevice: true } : {}) };
  };
  async function respond(res, result, includeQr = false) {
    const request = result.body?.request;
    // Rendering happens after storage commits, only on explicit initial/reload
    // requests, not on every poll. Code comparison remains usable without QR.
    if (includeQr && request?.reviewUrl) {
      try { request.qrDataUrl = await QRCode.toDataURL(request.reviewUrl, { width: 256, margin: 2, errorCorrectionLevel: "M" }); }
      catch { request.qrUnavailable = true; }
    }
    return json(res, result.status, result.body);
  }
  // A slot a departed device is releasing (device-slots.mjs): ask the router
  // for a fresh reading; clients retry DEVICE_REFRESH_REQUIRED meanwhile.
  const slotOutcome = (s, full) => {
    if (!full.refresh) return outcome(full.status, full.body);
    requestWifiRefresh(s, clock);
    return { ...outcome(full.status, full.body), wakeRouter: true };
  };
  const resume = (s, p) => pendingPairing(p) ? outcome(200, { request: view(s, p) })
    : outcome(409, { code: "PAIRING_RESTART_REQUIRED", error: "That earlier connection attempt has finished. Start a new attempt to confirm this device's current Wi-Fi connection." });
  function queue(s, p) {
    const v = pairingVoucher(s, p, clock());
    if (!v) return outcome(409, { error: "The bundle is unavailable, expired or out of data." });
    if (deviceRevocation(s, p.customerId, p.mac)) return outcome(409, { code: "DEVICE_DISCONNECT_PENDING", error: "Wait for this device's saved access to be removed from the router before approving it again." });
    if (s.routerCommands.some((c) => c.action === "disconnect_wifi_device" && c.device?.voucherId === v.id && c.device?.mac === p.mac && ["queued", "processing", "retry"].includes(c.status))) return outcome(409, { code: "DEVICE_DISCONNECT_PENDING", error: "Wait for this device's disconnection to be confirmed before reconnecting it." });
    if (!Number.isFinite(Date.parse(v.wifiDevicesAt)) || +clock() - Date.parse(v.wifiDevicesAt) > wifiReadingMaxAgeMs || Date.parse(v.wifiDevicesAt) > +clock() + 5000) {
      const refresh = requestWifiRefresh(s, clock);
      if (refresh.status >= 400) return outcome(refresh.status, { code: refresh.body.code, error: refresh.body.error });
      return { ...outcome(409, { code: "DEVICE_REFRESH_REQUIRED", error: "Refreshing connected devices. Wait a moment and try again." }), wakeRouter: true };
    }
    const reserved = s.wifiPairingRequests.filter((x) => x.id !== p.id && x.voucherId === v.id && x.status === "connecting").length;
    // Personal Unlimited (#334): registered devices hold their slots even when
    // offline (unless departed devices release theirs), and a removed one
    // until the router confirms it is gone.
    const full = slotRefusal(s, v, p.mac, reserved, clock());
    if (full) return slotOutcome(s, full);
    if ((v.wifiDevices || []).filter((d) => d.mac !== p.mac).length + reserved >= v.deviceLimit) return outcome(409, { error: "All device slots are in use. Disconnect a device and wait for confirmation." });
    p.status = "connecting"; p.updatedAt = clock().toISOString();
    const command = enqueueRouterCommand(s, { action: "connect_wifi_device", targetId: p.id }, clock);
    p.commandId = command.id; command.customerId = p.customerId;
    return outcome(202, { request: view(s, p) });
  }
  async function readTarget(input) {
    if (typeof router.readGuestDevice !== "function") throw Error("The router cannot verify new devices.");
    const result = await router.readGuestDevice({ mac: String(input.mac || "").toUpperCase(), address: String(input.address || "") });
    if (!result || result.server !== "ndahi-hotspot" || result.mac !== String(input.mac || "").toUpperCase() || result.address !== input.address || !result.hostId) throw Error("The router did not verify this device.");
    return result;
  }
  function create(s, prepared, input, device) {
    const p = { id: randomUUID(), customerId: prepared.customerId, voucherId: prepared.voucherId,
      routerRevision: prepared.revision, mac: device.mac, name: deviceName(device.name),
      target: { mac: device.mac, address: device.address, loginAddress: device.loginAddress, hostId: device.hostId },
      keyHash: hashSecret(input.key, pepper), protocol: input.protocol === matchingProtocol ? matchingProtocol : 2, status: input.protocol === matchingProtocol ? matchingStatus : "pending", at: clock().toISOString(),
      expiresAt: new Date(Math.min(+clock() + pairingLifetimeMs, Date.parse(s.vouchers.find((v) => v.id === prepared.voucherId).expiresAt))).toISOString(), codeAttempts: 0 };
    if (p.protocol === matchingProtocol) {
      setPairingReference(p, randomUUID(), pepper);
      p.requestedController = s.customers.find(c => c.id === prepared.customerId)?.wifiMainDevice?.controllerHash || null;
    }
    s.wifiPairingRequests.push(p); return p;
  }
  return async (req, res, url) => {
    const publicPath = ["config", "request", "status", "cancel", "redeem"].some((p) => url.pathname === publicRoot + "/" + p),
      accountPath = [accountRoot, accountRoot + "/approve", accountRoot + "/decline", accountRoot + "/manual", accountRoot + "/request", accountRoot + "/code", ownerConnect, ownerConnect + "/options"].includes(url.pathname);
    if (!publicPath && !accountPath && url.pathname !== voucherPath && url.pathname !== savePath) return NOT_HANDLED;
    if (url.pathname === publicRoot + "/config") {
      if (req.method !== "GET") return json(res, 405, { error: "Method not allowed." });
      return json(res, 200, await mutate((s) => ({ enabled: available(s), approvalRequired: approvalPolicy(s), matchingReferences: true,
        // A voucher code alone connects the device (#684), when switched on and the router admits devices.
        voucherConnect: voucherConnectEnabled(env) && approvalAvailable(s) && env.NETWORK_QUEUE_ENABLED !== "false" })));
    }
    // A voucher code alone connects this device (#684; canvas: PhoneVoucher). The
    // browser sends the same request until the answer carries a connection
    // request: the bundle is first prepared on the router, then the device joins.
    if (url.pathname === voucherPath) {
      if (req.method !== "POST") return json(res, 405, { error: "POST required." });
      if (!voucherConnectEnabled(env)) return json(res, 404, { code: "VOUCHER_CONNECT_OFF", error: "Sign in to use this voucher." });
      const input = await body(req), key = String(input.key || ""), wrong = wrongCode, locked = codesLocked;
      if (coverage?.access(req).allowed === false) return json(res, 403, { code: "WIFI_REQUIRED", error: "Join NDAHI Wi-Fi on this device to use a voucher code." });
      if (!/^[a-f0-9]{32,64}$/.test(key)) return json(res, 400, { error: "Reload the page and try again." });
      const address = ip(req);
      // Before the router is asked anything: the limits a changed MAC cannot reset.
      const open = await mutate((s) => voucherConnectLocked(s, { ip: address }, clock()) ? outcome(429, locked)
        : !approvalAvailable(s) || env.NETWORK_QUEUE_ENABLED === "false" ? outcome(503, { error: "Connecting with a code is unavailable right now. Sign in to use this voucher." }) : null, loaded({}));
      if (open) return json(res, open.status, open.body);
      let device;
      try { device = await readTarget(input); } catch (error) { return json(res, error.permanent ? 409 : 503, { error: error.permanent ? error.message : "The router could not verify this device. Stay on NDAHI Wi-Fi and try again." }); }
      const result = await mutate((s) => {
        const who = { ip: address, mac: device.mac };
        if (voucherConnectLocked(s, who, clock())) return outcome(429, locked);
        if (!approvalAvailable(s)) return outcome(503, { error: "Connecting with a code is unavailable right now. Sign in to use this voucher." });
        // This device's own code, typed again in this browser or another (#767).
        let held = holderFor(s, input.code, device.mac);
        if (!held) {
          const v = unassignedVoucher(s, input.code, clock()), plan = v && voucherPlan(s, v);
          if (!v || !plan) {
            recordWrongVoucherCode(s, who, clock());
            sec(s, "voucher_connect.failed", req, { mac: device.mac });
            return outcome(401, wrong);
          }
          const holder = startForDevice(s, v, plan, { mac: device.mac, key }, clock(), pepper);
          v.redeemedDevice = deviceKind(req.headers?.["user-agent"]);
          enqueueRouterCommand(s, { action: "sync_voucher", targetId: v.id }, clock);
          // The audit log names the voucher and the end of the device's Wi-Fi address, as device lists do.
          audit(s, "voucher.code_activated", req, { voucherId: v.id, device: device.mac.slice(-5) });
          held = { holder, voucher: v };
        }
        const { holder, voucher: v } = held, summary = { voucher: { code: v.code, plan: purchasedPlan(s, v)?.name || null, expiresAt: v.expiresAt, quotaBytes: v.quotaBytes, deviceLimit: v.deviceSlots || v.deviceLimit || 1, validityHours: v.validityHours ?? voucherPlan(s, v)?.validityHours ?? null } };
        if (v.status !== "active" || !(Date.parse(v.expiresAt) > +clock())) return outcome(409, { code: "VOUCHER_ENDED", error: "This voucher has ended." });
        if (v.routerSyncStatus === "dead_letter") return outcome(503, { error: "Wi-Fi preparation needs support review. Keep your slip." });
        if (v.routerSyncStatus !== "synchronized") return { ...outcome(202, { ...summary, preparing: true }), wakeRouter: true };
        // This browser's own request: one still under way, or its finished one while the
        // device is still online. A device that dropped off is connected again by the code.
        const mine = s.wifiPairingRequests.filter((p) => p.customerId === holder.id && matchesPairingSecret(key, p.keyHash, pepper, previousPepper));
        const existing = mine.find(pendingPairing) || ((v.wifiDevices || []).some((d) => d.mac === device.mac) && mine.findLast((p) => p.status === "connected"));
        if (existing) return outcome(200, { ...summary, request: view(s, existing) });
        const p = create(s, { customerId: holder.id, voucherId: v.id, revision: routerRevision(s) }, { key, protocol: 2 }, device);
        p.kind = "voucher_code"; p.holderKeyHash = holder.voucherHolder.keyHash; p.deviceKind = deviceKind(req.headers?.["user-agent"]);
        const queued = queue(s, p);
        if (queued.status !== 202) {
          s.wifiPairingRequests = s.wifiPairingRequests.filter((x) => x.id !== p.id);
          // The router's reading of connected devices is being refreshed: ask again shortly.
          if (queued.body?.code === "DEVICE_REFRESH_REQUIRED") return { ...outcome(202, { ...summary, preparing: true }), wakeRouter: true };
          return queued;
        }
        return outcome(202, { ...summary, request: view(s, p) });
      // The bundle this code names, and its holder's rows (#681).
      }, loaded({ vouchers: { code: [normalizeActivationCode(input.code)] } }, { keys: [`voucher:${normalizeActivationCode(input.code)}`] }));
      res.setHeader?.("cache-control", "no-store");
      await respond(res, result);
      if (result.status === 202 || result.wakeRouter) routerProcessor.wake();
      return;
    }
    // Save to my account (#684): the signed-in account takes the voucher this
    // browser started with its code, and the device with it. The proof is this
    // browser's key or, while the switch is on, the code typed again on the
    // device its approval names (#767). That second proof is checked as the
    // code page checks a code: the guess limits, then the router confirms the
    // device at its Wi-Fi address, and anything else reads as a wrong code.
    if (url.pathname === savePath) {
      if (req.method !== "POST") return json(res, 405, { error: "POST required." });
      const input = await body(req), code = normalizeActivationCode(input.code), address = ip(req),
        nothing = { code: "NOTHING_TO_SAVE", error: "There is no voucher on this device to save." };
      const account = (s) => { const a = auth(req, s, "dashboardSessions"); return a && s.customers.find((c) => c.id === a.customerId); };
      const save = (s, holder, c, proof, device) => {
        const saved = saveHolderToAccount(s, holder, c, clock());
        if (saved.status !== 200) return outcome(saved.status, saved.body);
        // Which proof saved it: this browser's key, or the code typed again on the device (#767).
        for (const v of saved.vouchers) audit(s, "voucher.saved_to_account", req, { voucherId: v.id, customerId: c.id, proof, ...(device ? { device: device.mac.slice(-5) } : {}) });
        sec(s, "voucher_connect.saved", req, { customerId: c.id, proof });
        return outcome(200, saved.body);
      };
      const finish = (result) => { res.setHeader?.("cache-control", "no-store"); return json(res, result.status, result.body); };
      const first = await mutate((s) => {
        const c = account(s);
        if (!c) return outcome(401, { error: "Customer session expired." });
        const holder = holderByKey(s, input.key, pepper, previousPepper);
        if (holder) return save(s, holder, c, "browser_key");
        if (!voucherConnectEnabled(env) || !code) return outcome(404, nothing);
        // Before the router is asked anything: the limits a changed MAC cannot reset.
        return voucherConnectLocked(s, { ip: address }, clock()) ? outcome(429, codesLocked) : null;
      // The signed-in account, and the holder this browser's key belongs to (#681).
      }, loaded(sessionRows?.(req), { first: [() => ({ rows: { customers: { "voucherHolder.keyHash": secrets(input.key) } } })] }));
      if (first) return finish(first);
      if (coverage?.access(req).allowed === false) return finish(outcome(403, { code: "WIFI_REQUIRED", error: "Join NDAHI Wi-Fi on this device to use a voucher code." }));
      let device;
      try { device = await readTarget(input); } catch (error) { return finish(outcome(error.permanent ? 409 : 503, { error: error.permanent ? error.message : "The router could not verify this device. Stay on NDAHI Wi-Fi and try again." })); }
      return finish(await mutate((s) => {
        const c = account(s);
        if (!c) return outcome(401, { error: "Customer session expired." });
        const who = { ip: address, mac: device.mac };
        if (voucherConnectLocked(s, who, clock())) return outcome(429, codesLocked);
        const held = holderOnDevice(s, code, device.mac);
        if (held) return save(s, held.holder, c, "device_code", device);
        // Already in this account (saved from another browser): nothing to save, and no guess.
        if (s.vouchers.some((v) => v.customerId === c.id && safeEqual(v.code, code))) return outcome(404, nothing);
        recordWrongVoucherCode(s, who, clock());
        sec(s, "voucher_connect.failed", req, { mac: device.mac, save: true });
        return outcome(401, wrongCode);
      // The signed-in account, and the bundle this code names with its holder's rows (#681).
      }, loaded({ ...sessionRows?.(req), vouchers: { code: [code] } }, { keys: [`voucher:${code}`] })));
    }
    if (req.method === "GET" && url.pathname === accountRoot) {
      const result = await mutate((s) => {
        const a = auth(req, s, "dashboardSessions"), c = a && s.customers.find((c) => c.id === a.customerId);
        if (!c) return outcome(401, { error: "Customer session expired." });
        if (c.status === "suspended" || c.suspended) return outcome(403, { error: "This account is suspended." });
        const requestedId = url.searchParams.get("request");
        if (requestedId && !pairingRequestId(requestedId)) return outcome(400, { error: "This device request link is invalid." });
        const rows = s.wifiPairingRequests.filter(p => p.customerId === c.id && (!requestedId || p.id === requestedId));
        if (requestedId && !rows.length) return outcome(404, { error: "This device request was not found in your account." });
        const controls = controller(req, s, c);
        return outcome(200, { enabled: available(s), isMainController: controls, deviceCapabilities: deviceCapabilities(s, c.id, clock()), mainRequired: deviceCapabilities(s, c.id, clock()).mainDeviceSupported && !mainRegistrationValid(s, c, pepper, previousPepper, clock()),
          requests: rows.slice(-20).reverse().map((p) => ({ ...view(s, p), ...reviewFacts(s, p),
            ...(controls && p.approvedBy === c.wifiMainDevice.controllerHash && codeFor(p) ? { approvalCode: codeFor(p) } : {}) })) });
      // The account's own requests and devices (#681).
      }, loaded(sessionRows?.(req))); return json(res, result.status, result.body);
    }
    if (req.method !== "POST") return json(res, 405, { error: "POST required." });
    const input = await body(req);
    // The owner's pairing code (#407): shown on Devices, typed on the new device.
    if (url.pathname === accountRoot + "/code") {
      const result = await mutate((s) => {
        const a = auth(req, s, "dashboardSessions"), c = a && s.customers.find((c) => c.id === a.customerId);
        if (!c) return outcome(401, { error: "Customer session expired." });
        if (c.status === "suspended" || c.suspended) return outcome(403, { error: "This account is suspended." });
        const v = s.vouchers.find((v) => v.customerId === c.id && v.status === "active");
        if (!v || !pairingVoucher(s, { customerId: c.id, voucherId: v.id }, clock())) return outcome(409, { code: "NO_ACTIVE_BUNDLE", error: "A pairing code needs a bundle that is running." });
        if (!deviceCapabilities(s, c.id, clock()).mainDeviceSupported) return outcome(409, { code: "PAIRING_UNSUPPORTED", error: "Your bundle doesn't share with other devices. Connect the other device with its own bundle." });
        if (!available(s)) return outcome(503, { error: "New device approvals are currently paused." });
        const issued = issuePairingCode(s, c, clock(), pepper);
        // Who showed it: a code can connect a device by itself (pairingCodeConnects,
        // owner 10 Dec), so the router worker rechecks this session and PIN first.
        Object.assign(c.pairingCode, { sessionId: a.id, pinVersion: hashSecret(c.pinHash, pepper) });
        return outcome(201, issued);
      });
      res.setHeader?.("cache-control", "no-store");
      return json(res, result.status, result.body);
    }
    const coded = url.pathname === publicRoot + "/request" && input.pairingCode !== undefined;
    if (coded) {
      // A pairing code always asks for the owner's approval with a reference.
      if (!normalizePairingCode(input.pairingCode)) return json(res, 400, { code: "PAIRING_CODE_INVALID", error: "Type the 6-digit code shown on the other phone." });
      input.protocol = matchingProtocol;
    }
    const sessionRequest = url.pathname === accountRoot + "/request";
    const start = url.pathname === publicRoot + "/request" || sessionRequest, owned = [ownerConnect, ownerConnect + "/options", accountRoot + "/manual"].includes(url.pathname);
    // Who a connection request is for: the signed-in account, the account a pairing code names, or a number.
    const finding = () => (owned || sessionRequest ? sessionRows?.(req) : coded ? { customers: { "pairingCode.hash": secrets(normalizePairingCode(input.pairingCode)) } } : { customers: { phone: [phone(input.phone)] } });
    if (start || owned) {
      if (input.protocol !== undefined && ![2, matchingProtocol].includes(input.protocol)) return json(res, 400, { error: "Reload the connection page to use a supported request." });
      if (sessionRequest) input.protocol = matchingProtocol;
      if (coverage?.access(req).allowed === false && url.pathname !== accountRoot + "/manual") return json(res, 403, { code: "WIFI_REQUIRED", error: "Join NDAHI Wi-Fi on this device before requesting access." });
      if (!/^[a-f0-9]{32,64}$/.test(String(input.key || ""))) return json(res, 400, { error: "Reload the connection page and try again." });
      const prepared = await mutate(async (s) => {
        if (coded && pairingCodeLocked(s, ip(req), clock())) return outcome(429, { code: "PAIRING_CODE_LOCKED", error: "Too many wrong codes. Wait 15 minutes, then try again." });
        const a = (owned || sessionRequest) && auth(req, s, "dashboardSessions"), c = (owned || sessionRequest) ? a && s.customers.find((c) => c.id === a.customerId)
          : coded ? customerForPairingCode(s, input.pairingCode, clock(), pepper, previousPepper) : s.customers.find((c) => c.phone === phone(input.phone));
        if (coded && !c) { recordWrongPairingCode(s, ip(req), clock()); return outcome(401, { code: "PAIRING_CODE_WRONG", error: "That code didn't work. Check it on the other phone; codes last 10 minutes." }); }
        if ((owned || sessionRequest) && !c) return outcome(401, { error: "Customer session expired." });
        if ((owned || sessionRequest) && (c.status === "suspended" || c.suspended)) return outcome(403, { error: "This account is suspended." });
        const current = c && activeSubscription(s, c.id, clock());
        let v = c && ((owned || sessionRequest || coded) ? (current?.status === "active" ? current : null)
          : s.vouchers.find((v) => v.customerId === c.id && safeEqual(v.code, normalizeActivationCode(input.code))));
        // A Personal Unlimited bundle waiting for its first connection (#334):
        // this device's access request is that connection, so the bundle
        // starts now and is prepared on the router before the device joins.
        const waiting = c && c.status !== "suspended" && !c.suspended && ((owned || sessionRequest) ? !v && waitingBundle(s, c.id, clock()) : !coded && isWaitingVoucher(v) && v);
        if (waiting && !waitingWindowOpen(waiting, clock())) return outcome(409, { code: "START_WINDOW_ENDED", error: "The time to start this bundle has ended. Contact support if you need help." });
        if (waiting && current?.status === "active" && current.id !== waiting.id) return outcome(409, { code: "ACTIVE_BUNDLE_EXISTS", error: "Your current bundle is still running. The saved bundle can start when it ends." });
        if (waiting && !startWaitingBundle(s, waiting, clock(), "device_request")) return outcome(409, { code: "BUNDLE_START_UNAVAILABLE", error: "This saved bundle needs support review before it can start. Do not pay again." });
        if (waiting) {
          v = waiting;
          // The device that started it, for the voucher page (#344).
          v.redeemedDevice = deviceKind(req.headers?.["user-agent"]);
          // Its clock starts once the router confirms it (#747); until then it
          // is being prepared, as a running bundle not yet on the router is.
          if (v.status === "available") return { ...outcome(owned ? 202 : 409, { code: "HOTSPOT_PENDING", error: "Your bundle is still being prepared. Please wait and try again." }), wakeRouter: true };
        }
        // A Home WISP bundle starts only on its registered router (#336), never from a device here.
        if (c && ((v && isHomeWisp(v) && v.status === "available") || (!v && (owned || sessionRequest) && waitingHomeWisp(s, c.id, clock())))) return outcome(409, { ...HOME_WISP_ROUTER_REQUIRED });
        if (v && c.status !== "suspended" && !c.suspended && v.status === "active" && v.routerSyncStatus !== "synchronized") {
          if (v.routerSyncStatus === "dead_letter") return outcome(503, { error: "Wi-Fi preparation needs support review. Do not pay again." });
          return { ...outcome(owned ? 202 : 409, { code: "HOTSPOT_PENDING", error: "Your bundle is still being prepared. Please wait and try again." }), wakeRouter: true };
        }
        if (!v || !pairingVoucher(s, { customerId: c.id, voucherId: v.id }, clock())) return outcome(401, { error: "Check the account number and active voucher. Your bundle must have data remaining." });
        if (!approvalAvailable(s) || env.NETWORK_QUEUE_ENABLED === "false") return outcome(503, { error: "Device access is unavailable. Contact the account owner." });
        const capabilities = deviceCapabilities(s, c.id, clock());
        if (!capabilities.mainDeviceSupported && !owned) return outcome(409, { code: sessionRequest ? "SINGLE_DEVICE_OWNER_CONNECT" : "OWNER_SIGN_IN_REQUIRED", error: "Sign in to the account and connect this device directly. This bundle does not use main-device approvals.", deviceCapabilities: capabilities });
        const single = capabilities.connectionMode === "single";
        const grant = deviceGrant(s, c.id, String(input.mac || "").toUpperCase());
        if (!available(s) && !grant) return outcome(503, { error: "New device approvals are currently paused." });
        const manual = url.pathname === accountRoot + "/manual";
        if (manual && (!controller(req, s, c) || input.confirm !== true)) return outcome(403, { error: "Use the main browser and confirm this is your device." });
        const existing = s.wifiPairingRequests.find((p) => p.customerId === c.id && matchesPairingSecret(input.key, p.keyHash, pepper, previousPepper));
        if (existing) return resume(s, existing);
        let replacement = null;
        // Personal Unlimited (#595): a device that holds the slot keeps it, online or
        // not, so another device is refused here and the customer replaces the
        // device (which removes its approval first). The one-device switch below
        // keeps the old device's approval; it is for bundles without slots.
        const slotsFull = slotRefusal(s, v, String(input.mac || "").toUpperCase(), 0, clock());
        if (slotsFull) return slotOutcome(s, slotsFull);
        if (single) {
          const competing = s.wifiPairingRequests.some(p => p.customerId === c.id && p.voucherId === v.id && p.status === "connecting");
          if (competing) return outcome(409, { code: "CONNECTION_IN_PROGRESS", error: "A device is already connecting or switching. Wait for router confirmation." });
          const age = +clock() - Date.parse(v.wifiDevicesAt);
          if (!Number.isFinite(age) || age < -5000 || age > wifiReadingMaxAgeMs) {
            const refresh = requestWifiRefresh(s, clock);
            return { ...outcome(409, { code: "DEVICE_REFRESH_REQUIRED", error: refresh.body.error || "Refreshing connected devices. Wait a moment and try again." }), wakeRouter: true };
          }
          const others = (v.wifiDevices || []).filter(d => d.mac !== String(input.mac || "").toUpperCase());
          if (others.length) {
            if (others.length !== 1 || !others[0].sessionId || !Number.isFinite(Date.parse(others[0].startedAt))) return outcome(409, { code: "DEVICE_REFRESH_REQUIRED", error: "The router must identify the exact current session before switching." });
            const occupied = others[0];
            if (input.replace !== true || !sameSession(input.replacement, occupied)) return outcome(409, {
              code: "SINGLE_DEVICE_SLOT_OCCUPIED", error: "Your bundle supports one device. Verify ownership to switch the current connection to this device.",
              replacement: { ...exactSession(occupied), name: deviceName(c.deviceNicknames?.[occupied.mac] || occupied.name) || "Unnamed device" } });
            replacement = exactSession(occupied);
          } else if (input.replace === true) return outcome(409, { code: "REPLACEMENT_CHANGED", error: "The current device changed. Check its connection again before switching." });
        }
        let recoveryVerified = false, qrVerified = null;
        if (input.qrAuthorization) {
          if (!owned || replacement) return outcome(409, { code: "QR_CONNECTION_CHANGED", error: "Manage device switching from your account; this QR cannot replace a connection silently." });
          qrVerified = consumeQrGrant(s, input.qrAuthorization, c, v, input, clock(), pepper, previousPepper);
          if (!qrVerified) return outcome(401, { code: "QR_AUTHORIZATION_EXPIRED", error: "Scan the QR and verify again. This connection authorization expired or was used." });
        }
        if (!qrVerified && (replacement || owned && !manual && !grant && (c.wifiFirstConnectedAt || !single && c.wifiMainDevice))) {
          const proofTarget = JSON.stringify([input.mac, input.address, routerRevision(s), ...(replacement ? ["single-switch", v.id, replacement] : [])]);
          if (url.pathname.endsWith("/options")) {
            if (!c.passkeys?.length) return outcome(400, { error: "Use your PIN to verify recovery." });
            return outcome(200, await profileProofOptions({ s, customer: c, session: a, type: "wifi_recovery", target: proofTarget, clock, rpID: customerRpID }));
          }
          if (input.recover !== true && !replacement) return outcome(409, { code: single ? "OWNER_VERIFICATION_REQUIRED" : "DEVICE_APPROVAL_REQUIRED", error: single ? "Verify account ownership to connect this device." : "Request access from the main device, or verify ownership to recover a lost main device.", deviceCapabilities: capabilities });
          const proof = await verifyProfileProof({ s, customer: c, session: a, input, type: "wifi_recovery", target: proofTarget, clock, rpID: customerRpID, origin: customerOrigin, pinThrottle });
          if (proof.throttle) return outcome(429, { error: "Verification is temporarily locked.", ...proof.throttle });
          if (!proof.verified) return outcome(401, { code: "VERIFICATION_FAILED", error: "Could not verify account ownership.", ...recordPinFailure(s, c, req, c.phone) });
          clearPinFailures(c);
          recoveryVerified = true;
        }
        if (url.pathname.endsWith("/options")) return outcome(400, { error: "Owner recovery is not needed for this device." });
        const recent = s.wifiPairingRequests.filter((p) => p.customerId === c.id && Date.parse(p.at) > +clock() - 900000);
        if (recent.length >= 10 || recent.filter(pendingPairing).length >= 3) return outcome(429, { error: "Too many access requests. Finish an existing request or try again later." });
        return { customerId: c.id, voucherId: v.id, revision: routerRevision(s), sessionId: a?.id, pinVersion: c.pinHash, recoveryVerified, replacement, qrVerified };
      }, loaded(finding()));
      if (prepared.status) {
        await respond(res, prepared, input.includeQr === true);
        if (prepared.wakeRouter) routerProcessor.wake();
        return;
      }
      let device;
      try { device = await readTarget(input); } catch (error) { return json(res, error.permanent ? 409 : 503, { error: error.permanent ? error.message : "The router could not verify this device. Stay on NDAHI Wi-Fi and try again." }); }
      const result = await mutate((s) => {
        const c = s.customers.find((c) => c.id === prepared.customerId), a = (owned || sessionRequest) && auth(req, s, "dashboardSessions");
        if (!approvalAvailable(s) || routerRevision(s) !== prepared.revision || !pairingVoucher(s, prepared, clock()) ||
          ((owned || sessionRequest) && (!a || a.id !== prepared.sessionId || c.pinHash !== prepared.pinVersion))) return outcome(409, { error: "Account, network or bundle details changed. Try again." });
        if (prepared.qrVerified) {
          // The QR scanned, which may belong to an ended bundle of this account (#412).
          const q = s.vouchers.find(v => v.id === (prepared.qrVerified.qrVoucherId || prepared.voucherId) && v.customerId === c.id);
          if (!q || !qrIdentityValid(q, c) || !matchesPairingSecret(q.qrConnectToken, prepared.qrVerified.qrHash, pepper, previousPepper)) return outcome(409, { code: "QR_AUTHORIZATION_EXPIRED", error: "This QR changed while identifying the device. Scan the replacement and verify again." });
        }
        const existing = s.wifiPairingRequests.find((p) => p.customerId === c.id && matchesPairingSecret(input.key, p.keyHash, pepper, previousPepper));
        if (existing) return resume(s, existing);
        const pending = s.wifiPairingRequests.filter((p) => p.customerId === c.id && pendingPairing(p));
        if (pending.length >= 3 || pending.some((p) => p.mac === device.mac)) return outcome(409, { error: "This device already has an access request. Continue that request or wait for it to expire." });
        const grant = deviceGrant(s, c.id, device.mac), manual = url.pathname === accountRoot + "/manual";
        if (manual && !controller(req, s, c)) return outcome(403, { error: "Main browser control changed. Verify your main device again." });
        const single = deviceCapabilities(s, c.id, clock()).connectionMode === "single";
        const first = owned && !manual && !grant && !c.wifiFirstConnectedAt && (single || !c.wifiMainDevice);
        if (owned && !manual && !grant && !first && !prepared.recoveryVerified && !prepared.qrVerified) return outcome(409, { error: "The first connection changed. Request approval or verify owner recovery." });
        if (first && pending.some((p) => p.kind === "bootstrap")) return outcome(409, { error: "The first device is already connecting. Wait for confirmation." });
        if (prepared.replacement) {
          const v = s.vouchers.find(v => v.id === prepared.voucherId);
          if (!single || !prepared.recoveryVerified || !v.wifiDevices?.some(d => sameSession(d, prepared.replacement))) return outcome(409, { code: "REPLACEMENT_CHANGED", error: "The current device changed. Check again before switching." });
          // The switch never gives a Personal Unlimited slot that another device holds (#595); the address is the router's.
          const full = slotRefusal(s, v, device.mac, 0, clock());
          if (full) return slotOutcome(s, full);
          if (pending.some(p => p.status === "connecting")) return outcome(409, { code: "CONNECTION_IN_PROGRESS", error: "A connection is already switching. Wait for confirmation." });
        }
        const p = create(s, prepared, input, device);
        // The requesting device's kind, for the owner's review (#370): a display hint only.
        p.deviceKind = deviceKind(req.headers?.["user-agent"]);
        // A pairing code works once (#407).
        const code = coded ? c.pairingCode : null;
        if (coded) { delete c.pairingCode; p.viaPairingCode = true; }
        if (url.pathname === ownerConnect) p.browserSessionId = a.id;
        if (prepared.replacement) {
          const v = s.vouchers.find(v => v.id === p.voucherId);
          p.kind = "single_switch"; p.ownerSessionId = a.id; p.ownerPinVersion = hashSecret(c.pinHash, pepper);
          p.replacedSession = prepared.replacement; p.status = "connecting"; p.updatedAt = clock().toISOString();
          const disconnected = requestWifiDisconnect(s, v, prepared.replacement, clock, { ownerVerified: true, retainApproval: true });
          if (disconnected.status !== 202) { s.wifiPairingRequests = s.wifiPairingRequests.filter(x => x.id !== p.id); return disconnected; }
          p.disconnectCommandId = disconnected.body.operation.id;
          const remove = s.routerCommands.find(c => c.id === p.disconnectCommandId);
          remove.kind = "wifi_single_disconnect"; remove.singleSwitchId = p.id;
          const command = enqueueRouterCommand(s, { action: "connect_wifi_device", targetId: p.id }, clock);
          command.kind = "wifi_single_connect"; command.customerId = p.customerId; p.commandId = command.id;
          return outcome(202, { request: view(s, p) });
        }
        if (grant) { p.kind = "reconnect"; p.grantApprovedAt = grant.approvedAt; }
        else if (owned && !manual) {
          p.kind = prepared.qrVerified ? "qr_owner" : first ? "bootstrap" : "recovery";
          if (prepared.qrVerified) Object.assign(p, { qrLinkHash: prepared.qrVerified.qrHash, qrVoucherId: prepared.qrVerified.qrVoucherId }); p.ownerSessionId = a.id; p.ownerPinVersion = hashSecret(c.pinHash, pepper);
        } else if (manual) { p.kind = "manual"; p.approvedBy = c.wifiMainDevice.controllerHash; }
        // The owner's phone showed this code (owner, 10 Dec): on a Personal Unlimited
        // bundle with a free slot the device connects now, without the main device's
        // approval, which a released main device can't give.
        else if (code?.sessionId && pairingCodeConnects(s.vouchers.find((v) => v.id === p.voucherId))) {
          p.kind = "pairing_code"; p.ownerSessionId = code.sessionId; p.ownerPinVersion = code.pinVersion;
        }
        if (grant || owned || p.kind === "pairing_code") {
          const queued = queue(s, p);
          if (queued.status !== 202) {
            s.wifiPairingRequests = s.wifiPairingRequests.filter((x) => x.id !== p.id);
            // Not connected (no free slot, a reading pending): the code still works for another try.
            if (code) c.pairingCode = code;
          } else if (p.kind === "pairing_code") {
            delete p.referenceNonce; delete p.referenceHash;
            sec(s, "wifi_pairing.code_connected", req, { customerId: c.id, requestId: p.id });
            queued.body.request = view(s, p);
          } else if (p.kind === "recovery" && c.wifiMainDevice && !single) {
            // Failed admission must leave the working controller intact.
            c.wifiMainDevice.controllerHash = "";
            sec(s, "customer.main_device.recovered", req, { customerId: c.id });
            queued.body.request = view(s, p);
          }
          return queued;
        }
        sec(s, "wifi_pairing.requested", req, { customerId: c.id, requestId: p.id });
        return outcome(201, { request: view(s, p) });
      }, loaded(finding()));
      await respond(res, result, input.includeQr === true);
      if (result.status === 202 || result.wakeRouter) routerProcessor.wake();
      return;
    }
    const result = await mutate((s) => {
      if (publicPath) {
        const p = s.wifiPairingRequests.find((p) => (p.id === input.id || url.pathname.endsWith("/status") && input.id === undefined && p.protocol === matchingProtocol && pendingPairing(p)) && matchesPairingSecret(String(input.key || ""), p.keyHash, pepper, previousPepper));
        if (!p) return outcome(404, { error: "Access request not found. Request access again." });
        if (url.pathname.endsWith("/redeem") && !deviceCapabilities(s, p.customerId, clock()).mainDeviceSupported) return outcome(409, { code: "OWNER_SIGN_IN_REQUIRED", error: "Sign in and connect this device directly. Main-device approval is unavailable on this bundle." });
        if (url.pathname.endsWith("/status")) {
          if (pendingPairing(p) && p.polledAt && +clock() - Date.parse(p.polledAt) < 1500) return outcome(429, { error: "Wait a moment before checking again." });
          p.polledAt = clock().toISOString(); return outcome(200, { request: view(s, p) });
        }
        if (url.pathname.endsWith("/cancel")) {
          if (!["pending", "awaiting_code", matchingStatus].includes(p.status)) return outcome(409, { error: "The request is already being handled. Check its status." });
          p.status = "cancelled"; delete p.codeHash; delete p.codeNonce; p.updatedAt = clock().toISOString(); return outcome(200, { request: view(s, p) });
        }
        if (p.protocol === matchingProtocol) return outcome(409, { error: "Only the main device can confirm this matching request. No approval-code entry is needed." });
        if (p.status === "connecting" || p.status === "connected") return outcome(200, { request: view(s, p) });
        if (p.status !== "awaiting_code" || !available(s)) return outcome(409, { error: "Wait for the main device to approve this request, or request access again if it expired." });
        const c = s.customers.find((c) => c.id === p.customerId);
        if (!c?.wifiMainDevice || c.wifiMainDevice.controllerHash !== p.approvedBy || p.routerRevision !== routerRevision(s) ||
          !matchesPairingSecret(c.pinHash, c.wifiMainDevice.pinVersion, pepper, previousPepper)) return outcome(409, { error: "Main-device control changed. Request approval again." });
        if (!/^\d{6}$/.test(String(input.approvalCode || "")) || !matchesPairingSecret(input.approvalCode, p.codeHash, pepper, previousPepper)) {
          p.codeAttempts++;
          if (p.codeAttempts >= 5) { p.status = "failed"; p.updatedAt = clock().toISOString(); delete p.codeHash; delete p.codeNonce; }
          return outcome(401, { code: "VERIFICATION_FAILED", error: p.status === "failed" ? "Too many incorrect codes. Request access again." : "The approval code is incorrect. Ask the main device for its current code." });
        }
        const queued = queue(s, p);
        if (queued.status === 202) { p.redeemedAt = clock().toISOString(); delete p.codeHash; delete p.codeNonce; }
        return queued;
      }
      const a = auth(req, s, "dashboardSessions"), c = a && s.customers.find((c) => c.id === a.customerId);
      if (!c) return outcome(401, { error: "Customer session expired." });
      if (!controller(req, s, c)) return outcome(403, { error: "Set a main device, then use its controlling browser to approve requests." });
      const p = s.wifiPairingRequests.find((p) => p.id === input.id && p.customerId === c.id);
      if (!p) return outcome(404, { error: "Access request not found." });
      if (p.protocol === matchingProtocol && ["connecting", "connected"].includes(p.status) && url.pathname.endsWith("/approve") && p.approvedBy === c.wifiMainDevice.controllerHash) return outcome(200, { request: view(s, p) });
      if (!["pending", "awaiting_code", matchingStatus].includes(p.status)) return outcome(409, { error: "This request has already been handled or expired." });
      if (url.pathname.endsWith("/decline")) {
        p.status = p.status === "awaiting_code" ? "cancelled" : "declined"; p.updatedAt = clock().toISOString(); delete p.codeHash; delete p.codeNonce;
        return outcome(200, { request: view(s, p) });
      }
      if (!available(s) || p.routerRevision !== routerRevision(s) || !pairingVoucher(s, p, clock())) return outcome(409, { error: "Network or bundle details changed. Request access again." });
      if (p.protocol === matchingProtocol) {
        if (p.status !== matchingStatus || !(Date.parse(p.expiresAt) > +clock()) ||
          p.requestedController && p.requestedController !== c.wifiMainDevice.controllerHash) return outcome(409, { error: "Main-device control changed or this request expired. Request access again." });
        const comparison = pairingReference(p, pepper, previousPepper);
        if (!comparison) return outcome(409, { code: "PAIRING_RESTART_REQUIRED", error: "This matching reference is unavailable. Start a fresh request." });
        if (input.confirmMatch !== true || !safeEqual(String(input.comparisonCode || ""), comparison)) return outcome(400, { error: "Compare the code on both devices and confirm that they match." });
        p.approvedBy = c.wifiMainDevice.controllerHash;
        const queued = queue(s, p);
        if (queued.status === 202) {
          p.confirmedAt = clock().toISOString();
          delete p.referenceNonce; delete p.referenceHash;
          sec(s, "wifi_pairing.approved", req, { customerId: c.id, requestId: p.id });
        } else delete p.approvedBy;
        return queued;
      }
      if (p.status === "pending" || p.approvedBy !== c.wifiMainDevice.controllerHash) {
        p.codeNonce = randomUUID(); p.approvedBy = c.wifiMainDevice.controllerHash; p.status = "awaiting_code";
        p.expiresAt = new Date(Math.min(+clock() + pairingLifetimeMs, Date.parse(s.vouchers.find((v) => v.id === p.voucherId).expiresAt))).toISOString();
        p.codeHash = hashSecret(pairingCode(p.id, p.codeNonce, pepper), pepper); p.updatedAt = clock().toISOString();
        sec(s, "wifi_pairing.approved", req, { customerId: c.id, requestId: p.id });
      }
      return outcome(200, { request: view(s, p), approvalCode: codeFor(p) });
    // A device reads its own request with its key; the owner acts on their account's (#681).
    }, loaded(publicPath ? { wifiPairingRequests: { keyHash: secrets(input.key) } } : sessionRows?.(req)));
    await respond(res, result, input.includeQr === true);
    if (result.status === 202 || result.wakeRouter) routerProcessor.wake();
  };
}
