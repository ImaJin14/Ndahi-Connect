import { json, body, ip } from "./http.mjs";
import { log, customerCsrfPaths, ensureState, authEdgeScopes, sec } from "./state.mjs";
import { safeEqual } from "../security.mjs";
import { randomUUID } from "node:crypto";
import { NOT_HANDLED } from "./routing.mjs";
export function createMiddleware({
  adminOrigins,
  customerOrigin,
  env,
  mutate,
  store,
  auth,
  clock,
  edgeWindowMs,
  edgeLimits,
  readState,
  sessionRows,
}) {
  return async function (req, res, url) {
    res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains; preload");
    res.setHeader(
      "content-security-policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader(
      "permissions-policy",
      "camera=(), microphone=(), geolocation=(), payment=(), publickey-credentials-get=()",
    );
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("x-content-type-options", "nosniff");
    const storeOrigin = env.STORE_APP_URL || "http://localhost:8083";
    const isStore = url.pathname.startsWith("/api/store/") || url.pathname.startsWith("/api/account/store/");
    const origin = req.headers.origin,
      isAdmin = url.pathname.startsWith("/api/admin/");
    if (origin) {
      // Echo the configured origin, never the request header, and never "null".
      const allowed =
        origin === "null"
          ? undefined
          : [...(isAdmin ? [] : [customerOrigin, ...(isStore ? [storeOrigin] : [])]), ...adminOrigins].find((trusted) => trusted === origin);
      if (!allowed) return json(res, 403, { error: "Origin is not allowed." });
      res.setHeader("access-control-allow-origin", allowed);
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader("vary", "Origin");
      if (req.method === "OPTIONS") {
        res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
        res.setHeader("access-control-allow-headers", "content-type, x-csrf-token, x-checkout-key");
        res.writeHead(204);
        return res.end();
      }
    }
    const serverToServer = [
      "/api/webhooks/flutterwave",
      "/api/webhooks/mesomb",
      "/api/csp-report",
    ].includes(url.pathname);
    if (env.NODE_ENV === "production" && req.method === "POST" && !serverToServer && !origin) {
      return json(res, 403, { error: "A trusted request origin is required." });
    }
    if (req.method === "POST" && url.pathname === "/api/csp-report") {
      const raw = await body(req, true);
      try {
        const parsed = JSON.parse(raw || "{}"),
          report = parsed["csp-report"] || parsed[0]?.body || parsed.body || {};
        await mutate((s) =>
          log(s, "security.csp_violation", {
            document: String(report["document-uri"] || report.documentURL || "").slice(0, 300),
            directive: String(
              report["violated-directive"] || report.effectiveDirective || "",
            ).slice(0, 100),
            blocked: String(report["blocked-uri"] || report.blockedURL || "").slice(0, 300),
          }),
          // One event-log entry, added without loading the log.
          { scope: [], load: [{ rows: { events: { id: [] } } }] },
        );
      } catch {
        // Malformed reports are intentionally discarded without affecting clients.
      }
      res.writeHead(204);
      return res.end();
    }
    if (env.NODE_ENV === "production" && req.method === "POST" && customerCsrfPaths[url.pathname]) {
      // Only the session rows this cookie can match decide the check.
      const state = readState ? await readState([{ rows: sessionRows(req) }]) : ensureState(await store.snapshot()),
        session = auth(req, state, "dashboardSessions");
      if (!session) return json(res, 401, { error: "Customer session expired." });
      if (!safeEqual(req.headers["x-csrf-token"] || "", session.csrfToken || "")) {
        return json(res, 403, {
          error: "Security token expired. Refresh the page and try again.",
        });
      }
    }
    const edgeScope = req.method === "POST" && authEdgeScopes[url.pathname];
    if (edgeScope) {
      const limited = await mutate((s) => {
        const cutoff = new Date(clock().getTime() - edgeWindowMs),
          recent = s.rateLimitEvents.filter(
            (event) =>
              event.scope === edgeScope && event.ip === ip(req) && new Date(event.at) > cutoff,
          );
        if (recent.length >= edgeLimits[edgeScope]) {
          sec(s, "auth.edge.throttled", req, { scope: edgeScope });
          return true;
        }
        s.rateLimitEvents.push({
          id: randomUUID(),
          scope: edgeScope,
          ip: ip(req),
          at: clock().toISOString(),
        });
        return false;
      // This address's recent attempts are all it reads (#283): it sits in
      // front of every sign-in and voucher code, and used to read the whole
      // state to count them. Being stopped adds a security-log entry. A
      // request with no address at all is counted with the others like it,
      // which a filter on the address cannot select: it keeps the whole state.
      }, { scope: [`edge:${edgeScope}:${ip(req)}`], ...(ip(req) ? { load: [{ rows: { rateLimitEvents: { ip: [ip(req)] }, securityEvents: { id: [] } } }] } : {}) });
      if (limited) {
        return json(
          res,
          429,
          {
            error: "Too many authentication requests. Try again later.",
          },
          { "retry-after": String(Math.ceil(edgeWindowMs / 1000)) },
        );
      }
    }
    return NOT_HANDLED;
  };
}
