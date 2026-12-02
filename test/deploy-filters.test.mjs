// Which changes deploy which Render service (#676).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEPLOY_IGNORED_PATHS, deploysService, globToRegExp, ignoredFor } from "../lib/deploy-filters.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVICES = Object.keys(DEPLOY_IGNORED_PATHS);

// The buildFilter ignoredPaths of each service, as render.yaml has them.
function blueprintFilters(text) {
  const found = {};
  for (const block of text.split(/\n  - type: /).slice(1)) {
    const name = /\n    name: (\S+)/.exec(block)?.[1], at = block.indexOf("\n    buildFilter:\n      ignoredPaths:\n");
    if (!name || at < 0) continue;
    const lines = block.slice(at).split("\n").slice(3), paths = [];
    for (const line of lines) { const m = /^        - "(.+)"$/.exec(line); if (!m) break; paths.push(m[1]); }
    found[name] = paths;
    assert.equal(/\n      paths:/.test(block.slice(at, at + 2000).split("\n    envVars:")[0]), false, `${name}: no included paths, so an unlisted file still deploys`);
  }
  return found;
}

test("render.yaml gives each web service the ignored paths in lib/deploy-filters.mjs, and no others", () => {
  assert.deepEqual(blueprintFilters(readFileSync(join(root, "render.yaml"), "utf8")), DEPLOY_IGNORED_PATHS);
  assert.deepEqual(SERVICES, ["ndahi-api", "ndahi-customer", "ndahi-admin", "ndahi-store"]);
});

// Every file a service loads, by following its imports from where it starts.
function loaded(entries) {
  const seen = new Set(), queue = entries.map((entry) => join(root, entry));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) queue.push(resolve(dirname(file), match[1]));
  }
  return [...seen].map((file) => relative(root, file).replaceAll("\\", "/"));
}
const scripts = (command) => [...command.matchAll(/node (\S+\.mjs)/g)].map((m) => m[1]);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
const STARTS = {
  "ndahi-api": [...scripts(pkg["start:api"]), ...scripts(pkg["check:environment"])],
  "ndahi-customer": ["static-server.mjs", ...scripts(pkg["check:environment"])],
  "ndahi-admin": ["static-server.mjs", ...scripts(pkg["check:environment"])],
  "ndahi-store": ["static-server.mjs", ...scripts(pkg["check:environment"])],
};
// The folders each site serves to browsers.
const SERVED = { "ndahi-customer": ["customer-app/index.html", "customer-app-v2/app.js", "shared-app/i18n.js"], "ndahi-admin": ["admin-app/index.html", "admin-app-v2/app.js", "shared-app/i18n.js"],
  "ndahi-store": ["store-app/index.html", "shared-app/i18n.js"], "ndahi-api": ["admin-app/voucher-slip.js", "lib/assets/fonts/DejaVuSans.ttf", "migrations/002_normalized_schema.sql"] };

test("no service ignores a file it loads, serves or installs from", () => {
  for (const service of SERVICES) {
    const files = loaded(STARTS[service]);
    assert.ok(files.length > 3, `${service}: its start files were found`);
    assert.deepEqual(files.filter((file) => ignoredFor(service, file)), [], `${service} ignores a file it imports`);
    for (const file of [...SERVED[service], "package.json", "package-lock.json", "render.yaml"]) assert.equal(ignoredFor(service, file), false, `${service} must deploy on ${file}`);
  }
});

test("documents, tests and design files deploy nothing; one site's change deploys that site only", () => {
  const all = (files) => SERVICES.filter((service) => deploysService(service, files));
  assert.deepEqual(all(["docs/operations/internet-links.md", "README.md", "test/server.test.mjs", ".github/workflows/ci.yml", "docs/redesign/screens/PhoneVoucher.dc.html"]), []);
  assert.deepEqual(all(["customer-app-v2/portal-internet.css"]), ["ndahi-customer"]);
  assert.deepEqual(all(["admin-app-v2/customers.js"]), ["ndahi-admin"]);
  assert.deepEqual(all(["store-app/app.js"]), ["ndahi-store"]);
  assert.deepEqual(all(["lib/api/payments.mjs"]), SERVICES, "the sites' server loads parts of lib/, so lib/ deploys everything");
  assert.deepEqual(all(["server.mjs", "migrations/020_x.sql"]), ["ndahi-api"]);
  // Shared code, the lockfile, and anything unlisted deploy every service.
  for (const file of ["shared-app/i18n/customer.js", "package-lock.json", "lib/ui-variant.mjs", "some-new-folder/file.js"]) assert.deepEqual(all([file]), SERVICES, file);
  // The old admin folder holds the voucher slip the API prints.
  assert.deepEqual(all(["admin-app/voucher-slip.js"]), ["ndahi-api", "ndahi-admin"]);
  // One deploying file among ignored ones is enough.
  assert.deepEqual(all(["docs/a.md", "customer-app-v2/app.js"]), ["ndahi-customer"]);
});

test("globs match as Render's do", () => {
  const m = (glob, file) => globToRegExp(glob).test(file);
  assert.equal(m("docs/**", "docs/a/b.md"), true); assert.equal(m("docs/**", "docsx/a"), false);
  assert.equal(m("**/*.md", "README.md"), true); assert.equal(m("**/*.md", "a/b/c.md"), true); assert.equal(m("**/*.md", "a/b/c.mdx"), false);
  assert.equal(m("server.mjs", "server.mjs"), true); assert.equal(m("server.mjs", "static-server.mjs"), false); assert.equal(m("server.mjs", "lib/server.mjs"), false);
  assert.equal(m("lib/*.mjs", "lib/api/x.mjs"), false);
});
