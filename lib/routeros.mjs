import { correlationHeaders } from "./correlation.mjs";
export function routerVoucherPayload(voucher) {
  if (!voucher?.id || !voucher?.code || !voucher?.planId || !voucher?.expiresAt) {
    throw new Error("Voucher is missing required RouterOS subscription fields");
  }
  const deviceLimit = Number(voucher.deviceLimit),
    quotaBytes = voucher.quotaBytes === null ? null : Number(voucher.quotaBytes);
  if (!Number.isInteger(deviceLimit) || deviceLimit < 1) {
    throw new Error("Voucher device limit is invalid");
  }
  if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) {
    throw new Error("Voucher quota is invalid");
  }
  if (voucher.directUsageOffset !== undefined && (!Number.isSafeInteger(voucher.directUsageOffset) || voucher.directUsageOffset < 0 || voucher.directUsageOffset > (voucher.usedBytes || 0))) {
    throw new Error("Converted direct usage offset is invalid");
  }
  // Usage counted before the router's counters last restarted (lib/router-queue.mjs).
  if (voucher.routerUsageOffset !== undefined && (!Number.isSafeInteger(voucher.routerUsageOffset) || voucher.routerUsageOffset < 0 ||
      (voucher.directUsageOffset || 0) + voucher.routerUsageOffset > (voucher.usedBytes || 0))) {
    throw new Error("Router usage offset is invalid");
  }
  if (Number.isNaN(Date.parse(voucher.expiresAt))) {
    throw new Error("Voucher expiry is invalid");
  }
  return {
    schemaVersion: 1,
    voucherId: voucher.id,
    username: voucher.code,
    password: voucher.code,
    profileId: voucher.planId,
    expiresAt: voucher.expiresAt,
    limitBytesTotal: quotaBytes === null ? null : Math.max(0, quotaBytes - (voucher.directUsageOffset || 0) - (voucher.routerUsageOffset || 0)),
    simultaneousUsers: deviceLimit,
    enabled: voucher.status === "active",
    ...(voucher.approvalRequired ? { approvalRequired: true } : {}),
    // Personal Unlimited sessions join the router's ndahi-personal address
    // list, which the sharing rules key on (#335). Never set for other bundles.
    ...(voucher.accessType === "personal_unlimited" ? { personalUnlimited: true } : {}),
    // Its IPv6 device rules end with it on the router (#443), when IPv6 is on.
    ...(voucher.ipv6Personal === true ? { ipv6: true } : {}),
  };
}

export class MockRouterOSAdapter {
  async revokeWifiDevice() { throw Error("Saved device removal requires the tested live router."); }
  async readGuestDevice() { throw Error("Assisted connection requires the tested live router."); }
  async connectWifiDevice() { throw Error("Assisted connection requires the tested live router."); }
  async disconnectWifiDevice() { return { confirmed: true, outcome: "disconnected", mode: "mock" }; }
  async grantCardPass() { throw Object.assign(Error("The card payment pass requires the tested live router."), { code: "CARD_PASS_UNAVAILABLE", permanent: true }); }
  async revokeCardPass() { return { confirmed: true, outcome: "absent", mode: "mock" }; }
  async syncVoucher(voucher) {
    const payload = routerVoucherPayload(voucher);
    return { synchronized: true, mode: "mock", voucherId: payload.voucherId };
  }
  async disconnectDevice(deviceId) {
    return { disconnected: true, mode: "mock", deviceId };
  }
  async syncSpeedQueue(input) {
    return { synchronized: true, mode: "mock", voucherId: input?.voucherId };
  }
  async disconnectVoucher(voucherId) {
    return { disconnected: true, mode: "mock", voucherId };
  }
  async readUsage() {
    return [];
  }
  async markInactive() {
    return { synchronized: true, mode: "mock" };
  }
  async readState() {
    return { vouchers: [], sessions: [] };
  }
}

export class RouterOSAdapter {
  async revokeWifiDevice(device) { return this.request("revokeWifiDevice", { device }); }
  async readGuestDevice(device) { return this.request("readGuestDevice", { device }); }
  async connectWifiDevice(device) { return this.request("connectWifiDevice", { device }); }
  async disconnectWifiDevice(device) { return this.request("disconnectWifiDevice", { device }); }
  async grantCardPass(input) { return this.request("grantCardPass", { input }); }
  async revokeCardPass(paymentId) { return this.request("revokeCardPass", { paymentId }); }
  constructor({ url, username, password }) {
    if (url && !/^https:\/\//i.test(url)) {
      throw new Error(
        "MIKROTIK_API_URL must use HTTPS through a VPN or restricted management network",
      );
    }
    this.url = url;
    this.username = username;
    this.password = password;
  }
  configured() {
    return Boolean(this.url && this.username && this.password);
  }
  async request(action, payload = {}) {
    if (!this.configured()) {
      throw new Error("MikroTik credentials are not configured");
    }
    const response = await fetch(
      `${this.url.replace(/\/$/, "")}/ndahi/${encodeURIComponent(action)}`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${
            Buffer.from(`${this.username}:${this.password}`).toString("base64")
          }`,
          "content-type": "application/json",
          accept: "application/json",
          ...correlationHeaders(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `MikroTik management request failed (${response.status})`,
      );
    }
    return response.json();
  }
  async syncVoucher(voucher) {
    return this.request("syncVoucher", routerVoucherPayload(voucher));
  }
  async disconnectDevice(deviceId) {
    return this.request("disconnectDevice", { deviceId });
  }
  async syncSpeedQueue(input) {
    return this.request("syncSpeedQueue", input);
  }
  async disconnectVoucher(voucherId) {
    return this.request("disconnectVoucher", { voucherId });
  }
  async readUsage(options) {
    return this.request("readUsage", options?.secondaryApprovalExpiry === true ? { secondaryApprovalExpiry: true } : {});
  }
  async markInactive() {
    return this.request("markInactive");
  }
  async readState(options) {
    return this.request("readState", options);
  }
}

export function routerAdapter(env = process.env) {
  return env.MIKROTIK_MODE === "live"
    ? new RouterOSAdapter({
      url: env.MIKROTIK_API_URL,
      username: env.MIKROTIK_USER,
      password: env.MIKROTIK_PASSWORD,
    })
    : new MockRouterOSAdapter();
}
