import { escapeHtml as h } from "/shared/safe-html.js";
import { credentialRequest, mountVerifiedForm, proofFields, proofButtons } from "./security-actions.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

const L = (key, values) => format(key, values || {}, currentLanguage());

// Change PIN (canvas: PhoneChangePin, #396; owner 26 Nov): Current PIN, New
// PIN, Type the new PIN again, the hint, then "Save new PIN" at the foot. The
// customer's other devices stay signed in; after saving, a link offers to sign
// them out. An account with no PIN yet sets one with its passkey (not drawn).
const PIN_INPUT = 'type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6"';
export function pinControls(customer) {
  const noPin = customer.pinConfigured === false;
  return `<h3>${h(L("portalChangePin"))}</h3>${noPin ? `<p>${h(L("pinChangeSetPin"))}</p>` : ""}<form id="changePin">${noPin ? "" : `<label>${h(L("pinChangeCurrent"))}<input name="currentPin" ${PIN_INPUT} autocomplete="current-password" required></label>`}<label>${h(L("pinChangeNew"))}<input name="newPin" ${PIN_INPUT} autocomplete="new-password" required></label><label>${h(L("pinChangeAgain"))}<input name="confirmPin" ${PIN_INPUT} autocomplete="new-password" required></label><p class="change-pin__hint">${h(L("pinChangeHint"))}</p><div class="change-pin__done" id="changePinDone" tabindex="-1" hidden><p role="status">${h(L("pinChangeDone"))}</p><a href="/dashboard#sessions">${h(L("pinChangeSignOutOthers"))}</a></div><div class="security-actions">${noPin ? (customer.passkeys ? `<button type="button" data-proof-passkey>${h(L("pinChangeSaveWithPasskey"))}</button>` : "") : `<button type="submit">${h(L("pinChangeSave"))}</button>`}<button type="button" class="secondary-action" data-cancel-security>Cancel</button></div><div data-proof-message role="status" aria-live="polite"></div></form>`;
}

// Recovery (no board): a verified email or an identity check with support.
// PIN or passkey only (#762): no account backup codes are offered or made.
export function recoveryControls(customer) {
  return `<h3>${h(L("recoveryTitle"))}</h3><p>${h(L("recoveryLede"))}</p><p>${h(L(customer.emailLinked ? "recoveryEmailLinked" : "recoveryNoEmail"))}</p><p><a href="/forgot-pin">${h(L("recoveryForgotLink"))}</a> · <a href="/help#recovery">${h(L("recoveryHelpLink"))}</a></p>`;
}

export function mountAccountRecovery({ root, call, customer, onChanged }) {
  // The two new PINs must match: the browser says so before anything is sent.
  const pinForm = root.querySelector("#changePin");
  pinForm?.addEventListener("input", () => {
    const next = pinForm.querySelector('[name="newPin"]'), again = pinForm.querySelector('[name="confirmPin"]');
    again.setCustomValidity(again.value && next.value !== again.value ? L("pinChangeMismatch") : "");
  });
  const path = "/api/account/security/pin";
  mountVerifiedForm({ root, form: pinForm, customer, call,
    options: (input) => call(path + "/options", { method: "POST", body: JSON.stringify(input) }),
    // v2 keeps the customer's other devices signed in (owner, 26 Nov).
    perform: (input) => credentialRequest(call, path, { ...input, keepOtherSessions: true }, "pin_change"),
    onSuccess: async () => {
      await onChanged({ panel: "pin", message: "" });
      const done = document.getElementById("changePinDone");
      if (done) { done.hidden = false; done.focus(); }
    },
  });
}
