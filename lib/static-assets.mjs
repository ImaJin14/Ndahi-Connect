import { readFile, readdir } from "node:fs/promises";
import { join, extname, posix } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";
import { phoneStylesheet } from "./phone-layout.mjs";
const br = promisify(brotliCompress), gz = promisify(gzip);
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".pdf": "application/pdf", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
const digest = (data) => createHash("sha256").update(data).digest("hex").slice(0, 20);

// phoneOnly: the customer app's phone screens at every width (owner, 2 Dec;
// shared-app/phone-layout.mjs). It changes the files, so it is part of the revision.
// supportPhone: the customer site's SUPPORT_PHONE, written into its service
// worker for the offline screen. Like telemetry it is the site's setting, not the
// release's, so it stays out of the revision; the worker's own etag changes.
export async function createAssetCatalog(root, { telemetry = false, phoneOnly = false, supportPhone = "" } = {}) {
  const sources = new Map();
  async function collect(dir, prefix = "") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name), key = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await collect(path, key);
      else if (entry.isFile() && types[extname(entry.name)]) sources.set(key, await readFile(path));
    }
  }
  await collect(root);
  await collect(join(process.cwd(), "shared-app"), "/shared");
  sources.set("/vendor/webauthn.js", await readFile(join(process.cwd(), "node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js")));
  // Reads voucher QRs where the browser has no BarcodeDetector (customer-app-v2/qr-scan.js).
  sources.set("/vendor/jsqr.js", await readFile(join(process.cwd(), "node_modules/jsqr/dist/jsQR.js")));
  sources.set("/vendor/web-vitals.js", await readFile(join(process.cwd(), "node_modules/web-vitals/dist/web-vitals.js")));
  const revision = digest(Buffer.concat([...sources].sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, data]) => [Buffer.from(key), data])
    .concat(phoneOnly ? [Buffer.from("phone-only")] : [])));
  const versions = new Map([...sources.keys()].filter((key) => extname(key) !== ".html").map((key) => [key, `/static${key.slice(0, -extname(key).length)}.${revision}${extname(key)}`]));
  const catalog = new Map();
  await Promise.all([...sources].map(async ([key, bytes]) => {
    const extension = extname(key);
    let data = bytes;
    if ([".html", ".css", ".js"].includes(extension)) {
      const resolve = (ref) => {
        if (/^(?:[a-z]+:|\/\/|#)/i.test(ref)) return ref;
        const [path, suffix = ""] = ref.split(/(?=[?#])/s, 2);
        const absolute = (path.startsWith("/") ? path : posix.join(posix.dirname(key), path)).replace(/^\/shared-app\//, "/shared/");
        return versions.has(absolute) ? versions.get(absolute) + suffix : ref;
      };
      let text = bytes.toString();
      if (extension === ".html") {
        text = text.replace("</head>", `<meta name="ndahi-release" content="${revision}"></head>`);
        // Phone screens only: the width checks first, the column last.
        if (phoneOnly) text = text.replace(/<head>/i, '<head><script src="/shared/phone-only.js"></script>').replace("</head>", '<link rel="stylesheet" href="/shared/phone-frame.css"></head>');
        if (telemetry) text = text.replace("</body>", '<script type="module" src="/shared/performance.js"></script></body>');
        text = text.replace(/\b(src|href)=(['"])([^'"]+)\2/g, (_, attr, quote, ref) => `${attr}=${quote}${resolve(ref)}${quote}`);
      }
      if (phoneOnly && extension === ".css" && key !== "/shared/phone-frame.css") text = phoneStylesheet(text);
      if (extension === ".css") text = text.replace(/url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/g, (_, quote, ref) => `url(${quote}${resolve(ref)}${quote})`);
      if (key === "/sw.js" && supportPhone) text = text.replace("const support = {};", `const support = ${JSON.stringify({ phone: supportPhone })};`);
      if (extension === ".js") text = text.replace(/\b(from\s+|import\s*)(['"])([^'"]+)\2/g, (_, prefix, quote, ref) => `${prefix}${quote}${resolve(ref)}${quote}`);
      data = Buffer.from(text);
    }
    const entry = { data, type: types[extension], etag: `"${digest(data)}"` };
    if ([".html", ".css", ".js", ".svg"].includes(extension) && data.length > 512) {
      [entry.br, entry.gzip] = await Promise.all([br(data), gz(data)]);
    }
    catalog.set(key, { ...entry, immutable: false });
    if (versions.has(key)) catalog.set(versions.get(key), { ...entry, immutable: true });
  }));
  return { catalog, revision };
}

export function sendAsset(req, res, entry, securityHeaders, cache = { immutable: "public, max-age=31536000, immutable", revalidate: "no-cache" }) {
  const encodings = new Map(String(req.headers["accept-encoding"] || "").split(",").map((part) => {
    const [name, weight] = part.trim().split(/;\s*q=/);
    return [name, weight === undefined ? 1 : Number(weight)];
  }));
  const encoding = ["br", "gzip"].find((name) => entry[name] && (encodings.get(name) ?? encodings.get("*") ?? 0) > 0);
  const data = encoding ? entry[encoding] : entry.data;
  // Callers may add their own Vary fields, such as Cookie for UI variants.
  const vary = ["Accept-Encoding", securityHeaders.vary].filter(Boolean).join(", ");
  const headers = { ...securityHeaders, "content-type": entry.type, vary, etag: entry.etag,
    "cache-control": entry.immutable ? cache.immutable : cache.revalidate,
    ...(encoding ? { "content-encoding": encoding } : {}),
  };
  if (String(req.headers["if-none-match"] || "").split(/,\s*/).some((tag) => tag.replace(/^W\//, "") === entry.etag || tag === "*")) {
    res.writeHead(304, headers); return res.end();
  }
  res.writeHead(200, { ...headers, "content-length": data.length });
  res.end(req.method === "HEAD" ? undefined : data);
}
