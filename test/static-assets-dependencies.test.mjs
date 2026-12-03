// #714: the static sites serve some files straight from node_modules
// (/vendor/*.js). Render installs with NODE_ENV=production, which leaves out
// devDependencies, so a vendor file from a dev-only package made every page of
// the portal and the store answer 503. Its health check now builds the files,
// so such a release fails its deploy instead of going live.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStaticServer } from "../static-server.mjs";

const read = async (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("every file the asset catalogue reads from node_modules comes from a production dependency", async () => {
  const source = await read("lib/static-assets.mjs"),
    pkg = JSON.parse(await read("package.json")),
    lock = JSON.parse(await read("package-lock.json"));
  const packages = [...new Set([...source.matchAll(/node_modules\/((?:@[^/"'`]+\/)?[^/"'`]+)\//g)].map((match) => match[1]))];
  assert.ok(packages.includes("jsqr") && packages.includes("web-vitals"), `vendor packages found: ${packages}`);
  for (const name of packages) {
    assert.ok(pkg.dependencies?.[name], `${name} must be in package.json dependencies, not devDependencies`);
    assert.ok(lock.packages[""].dependencies?.[name], `${name} must be a production dependency in package-lock.json`);
    assert.notEqual(lock.packages[`node_modules/${name}`]?.dev, true, `package-lock.json marks ${name} as dev-only`);
  }
});

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const quiet = (errors = []) => ({ info() {}, warn() {}, error: (event, fields) => errors.push({ event, ...fields }) });

test("the health check answers ok only when the site's files can be served", async (t) => {
  for (const kind of ["customer", "store", "admin"]) {
    const base = await listen(t, createStaticServer(kind, { apiUrl: "https://api.test", env: { NODE_ENV: "test" }, logger: quiet() }));
    const health = await fetch(base + "/healthz");
    assert.equal(health.status, 200, kind);
    assert.equal(await health.text(), "ok");
  }

  // A release whose files can't be read (here: started from a folder without them).
  const empty = await mkdtemp(join(tmpdir(), "ndahi-healthz-")), cwd = process.cwd();
  t.after(() => rm(empty, { recursive: true, force: true }));
  process.chdir(empty);
  try {
    for (const [kind, env] of [["customer", { NODE_ENV: "test" }], ["customer", { NODE_ENV: "test", UI_V2_OFF: "true" }], ["store", { NODE_ENV: "test" }]]) {
      const errors = [];
      const base = await listen(t, createStaticServer(kind, { apiUrl: "https://api.test", env, logger: quiet(errors) }));
      const health = await fetch(base + "/healthz");
      assert.equal(health.status, 503, `${kind} ${JSON.stringify(env)}`);
      assert.equal(health.headers.get("cache-control"), "no-store");
      assert.equal(errors[0]?.event, "static.assets_unavailable");
      assert.equal((await fetch(base + "/version.json")).status, 503);
    }
  } finally {
    process.chdir(cwd);
  }
});
