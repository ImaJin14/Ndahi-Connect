import { format, getPreferredLanguage } from "/shared/i18n.js";
import { withWifiHint } from "./hotspot-path.js";

// "Scan the QR instead" opens the camera here and reads the voucher QR, then
// opens the link it holds on this device. The browser's own BarcodeDetector
// reads it where there is one (Chrome on Android); elsewhere (Safari, Firefox)
// jsQR does, from /vendor/jsqr.js. Where there is no camera API (the Wi-Fi
// sign-in pop-up on iPhone and Android, an old browser, a page not served over
// HTTPS) the customer stays on the code screen and its message line says to
// type the code or scan with the camera app (owner, 6 Dec): the link fires a
// cancelable "qrscanunavailable" event that the page answers. A page that
// doesn't answer it follows the link to /help#scan-qr.
const L = (key) => format(key, {}, getPreferredLanguage());
const SELECTOR = 'a[data-qr-scan], a[href="/help#scan-qr"]';
// Printed slips always carry the production portal; staging reads them too.
const PORTAL_HOSTS = new Set(["portal.ndahiconnect.net"]);

let jsQrPromise;
function loadJsQr() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  if (!jsQrPromise) jsQrPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    let timer;
    const failed = () => { clearTimeout(timer); script.remove(); jsQrPromise = null; reject(new Error("jsQR could not load")); };
    script.src = "/vendor/jsqr.js";
    script.onload = () => { clearTimeout(timer); if (typeof window.jsQR === "function") resolve(window.jsQR); else failed(); };
    script.onerror = failed;
    timer = setTimeout(failed, 15000);
    document.head.appendChild(script);
  });
  return jsQrPromise;
}

// Something with detect(video) -> [{ rawValue }], or null when this browser can't scan.
async function qrDetector() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return null;
  if (typeof window.BarcodeDetector === "function") {
    try {
      if ((await window.BarcodeDetector.getSupportedFormats()).includes("qr_code")) return new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch (_) { /* jsQR below. */ }
  }
  try {
    const jsQR = await loadJsQr();
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d", { willReadFrequently: true });
    return {
      async detect(video) {
        // Scaled down so each read stays quick on older phones.
        const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        if (!canvas.width || !canvas.height) return [];
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" });
        return code ? [{ rawValue: code.data }] : [];
      },
    };
  } catch (_) { return null; }
}

// Only NDAHI links are opened, on this site, keeping the Wi-Fi hint.
export function scannedDestination(text, here = location) {
  let url;
  try { url = new URL(String(text).trim()); } catch (_) { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  if (url.hostname !== here.hostname && !PORTAL_HOSTS.has(url.hostname)) return null;
  return url.pathname + url.search + url.hash;
}

function element(tag, attrs = {}, text = "") {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text) node.textContent = text;
  return node;
}

function openScanner(detector, fallbackHref) {
  const dialog = element("dialog", { class: "qr-scan", "aria-labelledby": "qrScanTitle" });
  const title = element("h2", { id: "qrScanTitle", class: "qr-scan__title" }, L("qrScanTitle"));
  const view = element("div", { class: "qr-scan__view" });
  const video = element("video", { class: "qr-scan__video", playsinline: "", muted: "", autoplay: "" });
  video.muted = true;
  view.append(video, element("span", { class: "qr-scan__frame", "aria-hidden": "true" }));
  const status = element("p", { class: "qr-scan__status", role: "status", "aria-live": "polite" }, L("qrScanHint"));
  const help = element("a", { class: "qr-scan__help", href: fallbackHref }, L("qrScanHelp"));
  const close = element("button", { type: "button", class: "qr-scan__close" }, L("qrScanCancel"));
  dialog.append(title, view, status, help, close);
  document.body.append(dialog);

  let stream = null, timer = 0, done = false;
  const stop = () => {
    done = true;
    clearTimeout(timer);
    if (stream) for (const track of stream.getTracks()) track.stop();
    stream = null;
  };
  dialog.addEventListener("close", () => { stop(); dialog.remove(); });
  close.addEventListener("click", () => dialog.close());
  dialog.showModal();

  const scan = async () => {
    if (done) return;
    try {
      if (video.readyState >= 2) {
        for (const code of await detector.detect(video)) {
          const target = scannedDestination(code.rawValue);
          if (target) {
            status.textContent = L("qrScanOpening");
            stop();
            location.assign(withWifiHint(target));
            return;
          }
          status.textContent = L("qrScanNotNdahi");
        }
      }
    } catch (_) { /* A frame that can't be read; try the next one. */ }
    timer = setTimeout(scan, 250);
  };

  navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
    .then(async (media) => {
      if (done) { for (const track of media.getTracks()) track.stop(); return; }
      stream = media;
      video.srcObject = media;
      try { await video.play(); } catch (_) { /* autoplay starts it. */ }
      scan();
    })
    .catch(() => {
      view.hidden = true;
      status.textContent = L("qrScanBlocked");
    });
}

document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest(SELECTOR) : null;
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const fallbackHref = link.getAttribute("href") || "/help#scan-qr";
  qrDetector().then((detector) => {
    if (detector) return openScanner(detector, fallbackHref);
    const unavailable = new CustomEvent("qrscanunavailable", { bubbles: true, cancelable: true, detail: { message: L("qrScanUnavailable") } });
    if (link.dispatchEvent(unavailable)) location.assign(fallbackHref);
  });
});
