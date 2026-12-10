import { escapeHtml as h } from "/shared/safe-html.js";
import { runButton } from "/shared/pending.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { requestAdminActionProof } from "/action-proof.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
// purpose "pin" issues a support code for PIN recovery (Reset PIN on the
// customer page, canvas: AdminCustomerDetail reset=form/issued/refused, #765);
// "passkeys" removes a customer's lost passkeys (Phase 6); "phone" changes the
// number they sign in with (#398). All need the same case and identity check,
// and only an owner may run them (the server's rule).
const WORDS = {
  pin: { title: "rpTitle", lede: "rpLede", proof: "rpProof", submit: "rpSubmit", cancelled: "rpCancelled", verify: "rpRefusedVerify" },
  passkeys: { title: "adminRemoveCustomerPasskeys", lede: "rpPasskeysLede", proof: "rpPasskeysProof", submit: "rpPasskeysSubmit", cancelled: "rpPasskeysCancelled", verify: "rpRefusedVerifyOther", done: "rpPasskeysDone", doneNote: "rpPasskeysDoneNote" },
  phone: { title: "adminChangeCustomerPhone", lede: "rpPhoneLede", proof: "rpPhoneProof", submit: "rpPhoneSubmit", cancelled: "rpPhoneCancelled", verify: "rpRefusedVerifyOther", done: "rpPhoneDone", doneNote: "rpPhoneDoneNote" },
};
// The time the code stops working, in Douala ("18:21").
const until = (value) => new Date(value).toLocaleTimeString(currentLanguage() === "fr" ? "fr" : "en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Douala" });

// Why nothing happened, in the page's language. The server's refusals carry a
// code; anything else shows the server's own words, or a plain failure when
// there was no answer at all.
export function recoveryRefusal(error, purpose = "pin") {
  const words = WORDS[purpose] || WORDS.pin;
  if (error?.name === "AbortError") return L(words.cancelled);
  if (error?.code === "VERIFICATION_FAILED") return L(words.verify);
  if (error?.code === "RECOVERY_CODE_RECENT") return L("rpRefusedRecent");
  if (error?.status === 429) return L("rpRefusedTooMany");
  if (error?.code === "CUSTOMER_NOT_ACTIVE") return L("rpRefusedInactive");
  if (error?.status === 403) return L("rpRefusedOwner");
  if (error?.code === "RECOVERY_DETAILS_REQUIRED") return L("rpRefusedDetails");
  return error?.status && error.message ? error.message : L("rpFailed");
}

export function openAuthenticatorRecovery({ customerId, name = "", call, opener, purpose = "pin" }) {
  const phone = purpose === "phone", words = WORDS[purpose] || WORDS.pin;
  document.querySelector("[data-authenticator-recovery]")?.remove();
  const host = document.createElement("section"); host.className = "nd-panel admin-recovery"; host.dataset.authenticatorRecovery = "true";
  host.setAttribute("aria-labelledby", "adminRecoveryTitle");
  const title = (key) => `<h2 class="admin-recovery__title" id="adminRecoveryTitle" tabindex="-1">${h(L(key))}</h2>`;
  host.innerHTML = `${title(words.title)}<p class="admin-recovery__lede">${h(L(words.lede))}</p>
    <form class="admin-recovery__form"><input type="hidden" name="customerId" value="${h(customerId)}">${phone ? `<label class="admin-recovery__field">${h(L("rpPhoneNew"))}<input name="phone" type="tel" inputmode="tel" autocomplete="off" maxlength="20" required></label>` : ""}
    <div class="admin-recovery__pair"><label class="admin-recovery__field">${h(L("rpCase"))}<input name="caseReference" minlength="3" maxlength="80" pattern="[A-Za-z0-9._\\/\\-]{3,80}" title="${h(L("rpCaseRule"))}" autocomplete="off" spellcheck="false" required></label>
    <label class="admin-recovery__field">${h(L("rpMethod"))}<select name="verificationMethod"><option value="in_person">${h(L("rpInPerson"))}</option><option value="existing_verified_channel">${h(L("rpChannel"))}</option></select></label></div>
    <label class="admin-recovery__field">${h(L("rpReason"))}<textarea name="reason" rows="3" minlength="12" maxlength="500" required></textarea></label>
    <label class="admin-recovery__check"><input type="checkbox" name="confirmedIdentity" required>${h(L("rpConfirm"))}</label>
    <p class="admin-recovery__note">${h(L(words.proof))}</p>
    <div class="admin-recovery__actions"><button type="submit" class="nd-btn">${h(L(words.submit))}</button><button type="button" class="nd-btn nd-btn--secondary" data-close-authenticator-recovery>${h(L("adminCancel"))}</button></div>
    <p class="admin-recovery__error" role="alert" data-recovery-message hidden></p></form>`;
  // v2: opened from a customer's support actions, the form appears under them.
  const overview = opener && opener.closest(".admin-customer__overview");
  (overview || document.getElementById("customerRecords")).after(host);
  const form = host.querySelector("form"), message = host.querySelector("[data-recovery-message]");
  const say = (text) => { message.textContent = text; message.hidden = !text; };
  form.onsubmit = async (event) => {
    event.preventDefault(); event.stopPropagation();
    say("");
    const payload = Object.fromEntries(new FormData(form)); payload.confirmedIdentity = form.elements.confirmedIdentity.checked; payload.purpose = purpose;
    try {
      await runButton(form.querySelector('[type="submit"]'), L("rpVerifying"), async () => {
        Object.assign(payload, await requestAdminActionProof({ call, purpose: "support_recovery", input: { ...payload, recoveryPurpose: purpose } }));
        const result = await call("/api/admin/customers/recovery", { method: "POST", body: JSON.stringify(payload) });
        form.reset();
        if (words.done) {
          host.innerHTML = `${title(words.done)}<p class="admin-recovery__next" role="status">${h(L(words.doneNote))}</p><div class="admin-recovery__actions"><button type="button" class="nd-btn nd-btn--secondary" data-close-authenticator-recovery>${h(L("rpCloseDone"))}</button></div>`;
        } else {
          // The code, shown once (canvas: reset=issued). Closing it removes it for good.
          const who = name || L("adminUnnamedCustomer");
          host.setAttribute("data-sensitive-output", "");
          host.innerHTML = `${title("rpIssued")}<p class="admin-recovery__once" role="note"><strong>${h(L("rpOnce"))}</strong> ${h(L("rpOnceNote", { name: who, time: until(result.expiresAt) }))}</p>
            <code class="admin-recovery__code">${h(result.recoveryCode)}</code><p class="admin-recovery__next">${h(L("rpNext", { name: who }))}</p>
            <div class="admin-recovery__actions"><button type="button" class="nd-btn nd-btn--secondary" data-close-authenticator-recovery>${h(L("rpClose"))}</button></div>`;
        }
        host.querySelector("#adminRecoveryTitle").focus();
      }, { controls: Array.from(form.elements) });
    } catch (error) { if (form.isConnected) say(recoveryRefusal(error, purpose)); }
  };
  host.onclick = (event) => { if (event.target.closest("[data-close-authenticator-recovery]")) { host.textContent = ""; host.remove(); if (opener?.isConnected) opener.focus(); } };
  (phone ? form.elements.phone : form.elements.caseReference).focus(); host.scrollIntoView({ block: "nearest" });
}
