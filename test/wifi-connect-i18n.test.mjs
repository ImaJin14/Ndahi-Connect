// The Wi-Fi page and Use a bundle from another phone speak the customer's
// language (#760): customer-app-v2/hotspot.js and customer-app-v2/pair.js
// write no English of their own; every message comes from
// shared-app/i18n/wifi-connect.js, in English and French.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TRANSLATIONS, format } from "../shared-app/i18n.js";
import { en, fr } from "../shared-app/i18n/wifi-connect.js";

const FILES = ["customer-app-v2/hotspot.js", "customer-app-v2/pair.js"];
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

// The string literals of a script: quoted strings and the fixed parts of
// template literals, with comments and regular expressions skipped.
export function stringLiterals(source) {
  const found = [];
  let i = 0, last = "";
  const regexMayFollow = () => !last || /[(,=:[!&|?{};+\-*%<>~^]$/.test(last) || /^(return|typeof|case|in|of|new|delete|void|throw|else|do)$/.test(last);
  const line = (at) => source.slice(0, at).split("\n").length;
  function quoted(quote) {
    const start = i;
    let value = "";
    i++;
    while (i < source.length && source[i] !== quote) {
      if (source[i] === "\\") { value += source[i + 1]; i += 2; } else value += source[i++];
    }
    i++;
    found.push({ value, line: line(start) });
    last = "string";
  }
  function template() {
    let value = "", start = i;
    i++;
    while (i < source.length && source[i] !== "`") {
      if (source[i] === "\\") { value += source[i + 1]; i += 2; }
      else if (source[i] === "$" && source[i + 1] === "{") {
        found.push({ value, line: line(start) }); value = ""; i += 2;
        code(true); i++; start = i;
      } else value += source[i++];
    }
    i++;
    found.push({ value, line: line(start) });
    last = "string";
  }
  function regex() {
    let inClass = false;
    i++;
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      i++;
    }
    i++;
    while (/[a-z]/i.test(source[i] || "")) i++;
    last = "regex";
  }
  function code(untilBrace) {
    let depth = 0;
    while (i < source.length) {
      const c = source[i], next = source[i + 1];
      if (c === "/" && next === "/") { while (i < source.length && source[i] !== "\n") i++; continue; }
      if (c === "/" && next === "*") { i = source.indexOf("*/", i + 2) + 2; continue; }
      if (c === '"' || c === "'") { quoted(c); continue; }
      if (c === "`") { template(); continue; }
      if (c === "/") { if (regexMayFollow()) { regex(); continue; } last = "/"; i++; continue; }
      if (/\s/.test(c)) { i++; continue; }
      if (c === "{") depth++;
      if (c === "}") { if (untilBrace && depth === 0) return; depth--; }
      const word = /^[A-Za-z_$][\w$]*/.exec(source.slice(i, i + 40));
      if (word) { last = word[0]; i += word[0].length; continue; }
      last = c; i++;
    }
  }
  code(false);
  return found;
}

// English a customer could read: two words in a row, one capitalised word,
// or an ellipsis after letters. Markup (tags and their attributes) is not
// text, so it is removed first. i18n keys are single camelCase words.
const prose = (value) => {
  const text = value.replace(/<[^>]*>/g, " ");
  return /[A-Za-z]{2,}[,.;:!?'’]?\s+[A-Za-z]{2,}/.test(text) || /^\s*[A-Z][a-z]+[.…!?:]?\s*$/.test(text) || /[A-Za-z]…/.test(text);
};

test("the string scanner finds quoted and template text and skips comments and regular expressions", () => {
  const found = stringLiterals("// Not this one\nconst a = \"Hello there\", b = `Total ${n + \"x\"} left`; /* nor 'this' */ if (/['\"]/.test(a)) x = 4 / 2 / 1; const c = 'Done';").map((s) => s.value);
  assert.deepEqual(found, ["Hello there", "Total ", "x", " left", "Done"]);
  assert.equal(prose("Hello there"), true);
  assert.equal(prose("Done"), true);
  assert.equal(prose("Connecting…"), true);
  assert.equal(prose('<button type="submit">'), false);
  assert.equal(prose("wifiConnectTryAgain"), false);
  assert.equal(prose("/api/account/dashboard"), false);
  assert.equal(prose("TimeoutError"), false);
});

for (const file of FILES) {
  test(`${file} writes no English of its own`, () => {
    const english = stringLiterals(read(file)).filter((s) => prose(s.value));
    assert.deepEqual(english.map((s) => `line ${s.line}: ${s.value}`), [], "customer-visible words go through L() and shared-app/i18n/wifi-connect.js");
  });

  test(`${file}: every message key it uses exists in English and French`, () => {
    const source = read(file);
    const keys = new Set([...source.matchAll(/\bL\(\s*["'`]([A-Za-z][\w]*)["'`]/g)].map((m) => m[1]));
    for (const m of source.matchAll(/["'](pairMsgEnded_\w+)["']/g)) keys.add(m[1]);
    assert.ok(keys.size > 10, `${file} uses its message keys`);
    for (const key of keys) {
      assert.equal(typeof TRANSLATIONS.en[key], "string", `${key} has English`);
      assert.equal(typeof TRANSLATIONS.fr[key], "string", `${key} has French`);
    }
  });
}

test("every string in the Wi-Fi connection area is used, in English and French with the same placeholders", () => {
  const sources = FILES.map(read).join("\n");
  assert.deepEqual(Object.keys(fr).sort(), Object.keys(en).sort(), "the same keys in English and French");
  const names = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(en)) {
    assert.ok(new RegExp(`["'\`]${key}["'\`]`).test(sources), `${key} is used by hotspot.js or pair.js`);
    assert.ok(en[key].trim() && fr[key].trim(), `${key} is not empty`);
    assert.notEqual(fr[key], en[key], `${key} is translated`);
    assert.deepEqual(names(fr[key]), names(en[key]), `${key}: the same placeholders`);
    assert.doesNotMatch(fr[key], /'/, `${key}: French uses the typographic apostrophe`);
  }
});

test("English is what the pages said before, and the moved sentences are gone from the code", () => {
  const literals = FILES.flatMap((file) => stringLiterals(read(file)).map((s) => s.value)).join("\n");
  for (const value of Object.values(en)) {
    for (const part of value.split(/\{\w+\}/)) if (part.trim().length >= 12) assert.ok(!literals.includes(part.trim()), `"${part.trim()}" is not in the code`);
  }
  // A few the journeys and the boards rely on, word for word.
  assert.equal(format("wifiConnectSlotsFull", { count: 2 }, "en"), "All 2 device slots on your bundle are in use. Disconnect a device below, then tap Connect to Wi-Fi after confirmation.");
  assert.equal(format("wifiConnectReplaceBody", { name: "Phone", ending: "EE:01" }, "en"), "Currently connected: Phone · ending EE:01. Verify ownership to disconnect it and connect this device. Your paid data and expiry stay the same.");
  assert.equal(format("pairMsgNamedWaiting", { name: "Tablet" }, "en"), "Tablet is waiting for the main device to approve access.");
  assert.equal(format("pairMsgExpiresIn", { time: "4:05" }, "en"), "Request expires in 4:05.");
  assert.equal(format("pairMsgEnded", { status: "superseded" }, "en"), "Request superseded. Request access again.");
  for (const status of ["cancelled", "declined", "expired", "failed"]) assert.equal(en[`pairMsgEnded_${status}`], format("pairMsgEnded", { status }, "en"));
});

// The connection card's words are drawn in hotspot.html and also set by
// hotspot.js: both say the same English, so a change to one shows here.
test("the connection card's English in hotspot.html matches the Wi-Fi connection area", () => {
  const html = read("customer-app-v2/hotspot.html");
  const text = (pattern) => { const m = pattern.exec(html); assert.ok(m, `${pattern} is in hotspot.html`); return m[1].replace(/&#39;/g, "'"); };
  assert.equal(text(/data-finish-l="finishKicker">([^<]*)</), en.wifiCardKicker);
  assert.equal(text(/data-finish-l="finishTitle">([^<]*)</), en.wifiCardTitle);
  assert.equal(text(/data-finish-l="finishLede">([^<]*)</), en.wifiCardLede);
  assert.equal(text(/id="message"[^>]*>([^<]*)</), en.wifiCardPreparing);
  assert.equal(text(/id="connect"[^>]*>([^<]*)</), en.wifiCardConnect);
  assert.equal(text(/id="finishLater"[^>]*>([^<]*)</), en.wifiCardBack);
});

test("the pair page's own English in pair.html matches the Wi-Fi connection area", () => {
  const html = read("customer-app-v2/pair.html");
  for (const key of ["pairMsgChecking", "pairMsgRequestLabel", "pairMsgRefLabel", "pairMsgQrAlt", "pairMsgApprovalCode", "pairMsgEnterAndConnect", "pairMsgFinishLabel", "pairMsgDone"]) {
    assert.ok(html.includes(en[key].replace(/'/g, "&#39;")) || html.includes(en[key]), `pair.html says "${en[key]}"`);
  }
  assert.ok(html.includes(en.pairMsgDoneText), "pair.html says the Done note");
});
