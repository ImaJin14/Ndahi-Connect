import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createAssetCatalog } from "../lib/static-assets.mjs";
import { phoneMedia, phoneStylesheet, PHONE_WIDTH } from "../lib/phone-layout.mjs";

// Phone screens only (owner, 2 Dec: "switch off desktop mode, leaving only the
// mobile screens for now"): width conditions above a phone answer as a phone.
test("width conditions above a phone are rewritten; a phone's own conditions stay", () => {
  assert.equal(PHONE_WIDTH, 480);
  for (const [query, phone] of [
    ["(min-width: 768px)", "(min-width: 100000px)"], ["(min-width:1000px)", "(min-width: 100000px)"], ["screen and (min-width: 1024px)", "screen and (min-width: 100000px)"],
    ["(max-width: 767.98px)", "(max-width: 100000px)"], ["(max-width:480px)", "(max-width: 100000px)"], ["(max-width:620px)", "(max-width: 100000px)"],
    ["(max-width:420px)", "(max-width:420px)"], ["(min-width: 360px)", "(min-width: 360px)"], ["(pointer: coarse)", "(pointer: coarse)"], ["print", "print"],
  ]) assert.equal(phoneMedia(query), phone, query);
  assert.equal(phoneStylesheet("a{}@media (min-width: 768px) { .x { display: none } }@media(max-width:420px){.y{}}"),
    "a{}@media (min-width: 100000px) { .x { display: none } }@media(max-width:420px){.y{}}");
});

test("the customer catalogue in phone-only mode: width checks first, the column last, its own revision", async () => {
  const root = join(process.cwd(), "customer-app-v2");
  const [phone, responsive] = await Promise.all([createAssetCatalog(root, { phoneOnly: true }), createAssetCatalog(root)]);
  assert.notEqual(phone.revision, responsive.revision, "cached files of one mode are never served as the other");
  const page = phone.catalog.get("/index.html").data.toString(), before = responsive.catalog.get("/index.html").data.toString();
  assert.match(page, /<head><script src="\/static\/shared\/phone-only\.[0-9a-f]{20}\.js"><\/script>/);
  assert.match(page, /<link rel="stylesheet" href="\/static\/shared\/phone-frame\.[0-9a-f]{20}\.css"><\/head>/);
  assert.doesNotMatch(before, /phone-only|phone-frame/);
  const components = phone.catalog.get("/shared/ui/components.css").data.toString();
  assert.match(components, /@media \(min-width: 100000px\)\s*\{ \.nd-narrow-only/);
  assert.match(components, /@media \(max-width: 100000px\)\s*\{ \.nd-wide-only/);
  assert.match(phone.catalog.get("/shared/phone-frame.css").data.toString(), /@media \(min-width: 481px\)/, "the frame keeps its own condition");
});
