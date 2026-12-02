// Which changes deploy which Render service (#676, part of #617).
//
// Each web service in render.yaml carries these as its buildFilter
// `ignoredPaths`: a commit that changes only ignored files does not build or
// deploy that service. Nothing is listed as an included path, so a file nobody
// thought of still deploys everything, which is the safe way to be wrong.
// test/deploy-filters.test.mjs holds render.yaml to these lists and proves no
// service ignores a file it loads.
//
// Globs are Render's: `*` within a folder, `**` across folders.

// Never part of a running service: documents, tests, CI, design files, monitoring configuration.
const NEVER = ["docs/**", "test/**", "**/*.md", ".github/**", ".claude/**", "monitoring/**"];
// The API's own files, which the three sites do not load. `lib/` is not here:
// the sites' server loads parts of it (lib/api/http.mjs and state.mjs among them).
const API_ONLY = ["server.mjs", "migrations/**", "routeros/**", "backups/**"];

export const DEPLOY_IGNORED_PATHS = {
  // The API renders voucher slips with admin-app/voucher-slip.js, so the old admin folder stays.
  "ndahi-api": [...NEVER, "customer-app/**", "customer-app-v2/**", "admin-app-v2/**", "store-app/**", "public/**", "static-server.mjs"],
  "ndahi-customer": [...NEVER, ...API_ONLY, "admin-app/**", "admin-app-v2/**", "store-app/**", "public/**"],
  "ndahi-admin": [...NEVER, ...API_ONLY, "customer-app/**", "customer-app-v2/**", "store-app/**", "public/**"],
  "ndahi-store": [...NEVER, ...API_ONLY, "customer-app/**", "customer-app-v2/**", "admin-app/**", "admin-app-v2/**", "public/**"],
};

// A Render glob as a regular expression.
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      // `**/` is any number of folders, none included; a trailing `**` is everything below.
      if (glob[i + 2] === "/") { out += "(?:[^/]+/)*"; i += 2; } else { out += ".*"; i += 1; }
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
const matchers = new Map();
export function ignoredFor(service, file) {
  if (!matchers.has(service)) matchers.set(service, (DEPLOY_IGNORED_PATHS[service] || []).map(globToRegExp));
  return matchers.get(service).some((pattern) => pattern.test(file));
}
// Whether any of these changed files deploys the service. An unknown service deploys on anything.
export const deploysService = (service, files) => files.some((file) => !ignoredFor(service, file));
