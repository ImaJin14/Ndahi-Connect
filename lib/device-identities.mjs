import { deviceCapabilities } from "./device-capabilities.mjs";
import { hashSecret, safeEqual } from "./security.mjs";
import { cookies } from "./api/http.mjs";
import { departedMain } from "./device-slots.mjs";

// A hostname is a display label supplied by an untrusted network client.
export const deviceName = (value) => typeof value === "string"
  ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 80) : "";
export const routerRevision = (s) => s.networkSetup?.connections?.router?.revision || "";
// The registration itself: approval expiry and revocation keep exempting it.
export const isRegisteredMainDevice = (s, customer, mac) => Boolean(customer?.wifiMainDevice &&
  customer.wifiMainDevice.mac === mac && customer.wifiMainDevice.routerRevision === routerRevision(s));
// The main device's role. One the router has disconnected is released
// (device-slots.mjs, owner 10 Dec): it isn't the main device until it is back online.
export const isMainDevice = (s, customer, mac, now = new Date()) => deviceCapabilities(s, customer?.id, now).mainDeviceSupported &&
  isRegisteredMainDevice(s, customer, mac) && !departedMain(s, customer, now);
export function mainDeviceView(s, customer, now = new Date()) {
  const main = customer?.wifiMainDevice;
  if (!main || !deviceCapabilities(s, customer?.id, now).mainDeviceSupported || departedMain(s, customer, now)) return null;
  const device = s.vouchers.filter((v) => v.customerId === customer.id && v.status === "active")
    .flatMap((v) => v.wifiDevices || []).find((d) => isMainDevice(s, customer, d.mac, now));
  return { mac: main.mac, name: deviceName(device?.name) || deviceName(main.name),
    selectedAt: main.selectedAt, routerChanged: main.routerRevision !== routerRevision(s) };
}
export function isMainController(req, customer, pepper, previousPepper = "") {
  const main = customer?.wifiMainDevice, token = cookies(req).ndahi_main_device;
  if (!main?.controllerHash || !token || !customer.pinHash) return false;
  // Recovery/PIN changes revoke control even if a remembered cookie survives.
  return [pepper, previousPepper].filter(Boolean).some((secret) =>
    safeEqual(main.controllerHash, hashSecret(token, secret)) &&
    safeEqual(main.pinVersion, hashSecret(customer.pinHash, secret)));
}

export function mainRegistrationValid(s, customer, pepper, previousPepper = "", now = new Date()) {
  const main = customer?.wifiMainDevice;
  return Boolean(main?.controllerHash && main.routerRevision === routerRevision(s) && customer.pinHash && !departedMain(s, customer, now) &&
    [pepper, previousPepper].filter(Boolean).some(key => safeEqual(main.pinVersion, hashSecret(customer.pinHash, key))));
}
