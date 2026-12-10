import { credentialRequest, mountVerifiedForm, proofFields, proofButtons } from "./security-actions.js";

export function pinControls(customer) {
  return `<h3>Change PIN</h3><p>${customer.pinConfigured === false ? "Set a PIN by verifying your existing passkey, or use account recovery." : "Verify your current PIN or passkey to choose a new PIN."}</p><form id="changePin">${proofFields(customer)}<label>New four-digit PIN<input name="newPin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" required></label><label>Confirm new PIN<input name="confirmPin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" required></label><p>Changing your PIN signs out other portal sessions and invalidates saved account backup codes. Your Wi-Fi devices and bundles stay connected.</p><div class="security-actions">${proofButtons(customer, "Change PIN")}<button type="button" class="secondary-action" data-cancel-security>Cancel</button></div><div data-proof-message role="status" aria-live="polite"></div></form>`;
}

export function recoveryControls(customer) {
  return `<h3>Recover account access</h3><p>Forgotten PIN or unavailable passkey? Use your verified email, an account backup code, or an identity check with support.</p><p>${customer.emailLinked ? "Your verified email is available for PIN recovery." : "No verified email is linked. Add and confirm an email in Account, or keep account backup codes offline."}</p><p><a href="/forgot-pin">Recover a forgotten PIN</a> · <a href="/help#recovery">Get account recovery help</a></p>`;
}

export function mountAccountRecovery({ root, call, customer, onChanged }) {
  // The API no longer makes account backup codes (#762); saved codes still
  // work on Forgot PIN.
  const form = root.querySelector("#changePin"), path = "/api/account/security/pin";
  mountVerifiedForm({ root, form, customer, call,
    options: (input) => call(path + "/options", { method: "POST", body: JSON.stringify(input) }),
    perform: (input) => credentialRequest(call, path, input, "pin_change"),
    onSuccess: () => onChanged({ panel: "pin", message: "PIN changed. Other portal sessions and previous account backup codes were revoked." }),
  });
}
