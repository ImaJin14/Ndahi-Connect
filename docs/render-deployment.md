# Render deployment

The root `render.yaml` provisions four resources from this GitHub repository:

- `ndahi-customer`: customer portal web service
- `ndahi-admin`: administrator web service
- `ndahi-api`: API web service
- `ndahi-postgres`: private PostgreSQL database

The Blueprint intentionally does not declare custom domains yet. Start with the Render-provided URLs, verify the full system, and attach live DNS afterward.

Use `docs/render-required-values.txt` as the copy-and-fill worksheet for the Blueprint creation form. It contains no real secrets and must remain that way.

## 1. Push and connect the Blueprint

1. Push the repository to GitHub.
2. In Render, select **New → Blueprint**.
3. Connect the GitHub repository and select `render.yaml`.
4. Review the Frankfurt-region resources and instance plans.
5. Enter every value Render marks as **required during creation**.

Render generates the three application secrets and obtains `DATABASE_URL` from the managed database. Do not copy the local `.env` into Render.

The API Blueprint sets `TRUST_PROXY=render`. This makes security logs and rate limits use Cloudflare's protected `CF-Connecting-IP` value. Do not set this value on a deployment that can be reached directly without Render's proxy; direct deployments intentionally use the socket peer address and ignore caller-provided forwarding headers.

Authentication requests also have durable, shared limits configured by `AUTH_EDGE_WINDOW_SECONDS`, `AUTH_EDGE_CUSTOMER_MAX`, `AUTH_EDGE_RESET_MAX`, and `AUTH_EDGE_ADMIN_MAX`. Keep these values consistent across every API instance. The defaults allow 300 customer-authentication requests, 20 PIN-reset requests, and 30 administrator-authentication requests per trusted client IP in 15 minutes; endpoint-specific failure lockouts remain stricter.

The Blueprint sets `DATABASE_SSL=false` because `fromDatabase.connectionString` uses Render's same-region private network URL. External PostgreSQL connections must use TLS; do not reuse this setting with an external database URL.

The first deployment uses `BOOTSTRAP_MODE=true`. In this mode health reports `status: "bootstrap"` and `operational: false`; plans, accounts and administration remain available, while provider and network actions depend on their configured capabilities. After every production URL and provider secret is configured, change the API's `BOOTSTRAP_MODE` value to `"false"` in `render.yaml` and merge it through a reviewed pull request. Do not change it only in the dashboard: the pre-deploy environment check rejects any value that differs from the Blueprint. Never serve customers while bootstrap mode is enabled.

Every web service runs `npm run check:environment -- <service>` before it deploys (DEP-005). The check compares the live environment with `render.yaml` and fails the deploy when a pinned value differs, a generated or database value is missing, or a URL is not an exact HTTPS origin. While `BOOTSTRAP_MODE=true`, missing provider secrets and temporary `onrender.com` hosts are listed as warnings. After launch they block the deploy. See [API deployment readiness](operations/api-deployment-readiness.md#environment-drift-validation-dep-005).

## 2. Initial URL variables

After Render assigns the three service URLs, configure these values. Substitute the exact hostnames Render gives you if a service name receives a suffix.

### Customer service

```dotenv
API_URL=https://ndahi-api.onrender.com
```

### Admin service

```dotenv
API_URL=https://ndahi-api.onrender.com
```

### API service

```dotenv
CUSTOMER_APP_URL=https://ndahi-customer.onrender.com
ADMIN_APP_URL=https://ndahi-admin.onrender.com
API_URL=https://ndahi-api.onrender.com
ALLOWED_ADMIN_ORIGINS=https://ndahi-admin.onrender.com
WEBAUTHN_RP_ID=ndahi-admin.onrender.com
```

`WEBAUTHN_RP_ID` is a hostname only—never include `https://` or a path.

## 3. Required secrets and integrations

Provide these in the Blueprint creation form or the API service Environment page:

```dotenv
ADMIN_BOOTSTRAP_PASSWORD=<unique password of at least 14 characters>
ADMIN_MFA_CODE=<temporary six-digit recovery code>
MESOMB_APPLICATION_KEY=<MeSomb application key>
MESOMB_ACCESS_KEY=<MeSomb access key>
MESOMB_SECRET_KEY=<MeSomb secret key>
MESOMB_WEBHOOK_SECRET=<MeSomb endpoint signing secret beginning with whsec_>
FLW_SECRET_KEY=<Flutterwave secret key>
FLW_SECRET_HASH=<Flutterwave webhook secret hash>
EMAIL_API_KEY=<Resend API key beginning with re_>
EMAIL_FROM=NDAHI Connect <connect@updates.ndahiconnect.net>
MIKROTIK_API_URL=<HTTPS address reachable from Render>
MIKROTIK_USER=<restricted bridge user>
MIKROTIK_PASSWORD=<bridge password>
OMADA_API_URL=<HTTPS address reachable from Render>
OMADA_API_TOKEN=<controller token>
```

`PAYMENT_MODE=mesomb` makes MeSomb the only visible and active payment provider. Keep the Flutterwave values stored for the later approval switch; they are ignored while MeSomb is selected. Configure the MeSomb webhook endpoint as `https://api.ndahiconnect.net/api/webhooks/mesomb` and subscribe to payment transaction success/failure events.

Production validation deliberately stops the API if a provider remains mocked, a URL is insecure, or a required secret is absent.

For voucher confirmations, add `updates.ndahiconnect.net` in Resend and copy the
SPF and DKIM records Resend supplies into IONOS DNS. Wait until Resend marks the
domain verified before committing `BOOTSTRAP_MODE: "false"`. The API sends only after
Flutterwave verification and records delivery status on the voucher; a failed
email does not reverse payment or deactivate access.

Connecting with a voucher code alone (#684) stays off until `VOUCHER_CODE_CONNECT=on` is set on the API service; `render.yaml` declares it with `sync: false`. Set it only after the on-site tests in `docs/operations/voucher-code-connect.md`. Until then **I have a code** leads to Sign in, as before.

Bundle speed limits (#263) stay off until `ROUTER_SPEED_LIMITS=on` is set on the API service. `render.yaml` declares it with `sync: false`. Set it only after the RB5009 check in `docs/operations/router-command-queue.md`, including the FastTrack exclusion. The deploy's environment check refuses any value other than `on` or `off`.

MikroTik and Omada endpoints on a private on-site LAN are not directly reachable from Render. Route them through the restricted on-site management bridge, a VPN, or a mutually authenticated tunnel. Never expose the router administration UI directly.

## 4. Verify the temporary deployment

Confirm:

- `https://<api-host>/api/health` returns HTTP 200 and confirms the database is readable.
- The customer portal loads its plans and can complete a controlled payment test.
- The admin origin can sign in and other origins are rejected.
- PostgreSQL retains data across an API redeploy.
- Flutterwave webhook signatures are accepted only with the configured hash.
- Router and Omada health checks reach the on-site bridge.

Enroll only temporary passkeys on the Render hostname. WebAuthn credentials are bound to their hostname and cannot move to the final admin domain.

## 5. Connect live DNS

The Blueprint now declares all three production domains. After syncing it,
Render displays the exact DNS target for each service. Create the records shown
by Render at the DNS provider for `ndahiconnect.net`; do not guess Render's
targets or copy the temporary service URLs as IP addresses.

Add each domain to its matching Render service:

| Service | Domain |
|---|---|
| `ndahi-customer` | `portal.ndahiconnect.net` |
| `ndahi-admin` | `admin.ndahiconnect.net` |
| `ndahi-api` | `api.ndahiconnect.net` |

Create the DNS records Render displays and wait for certificate verification. Then update the environment values:

```dotenv
CUSTOMER_APP_URL=https://portal.ndahiconnect.net
ADMIN_APP_URL=https://admin.ndahiconnect.net
API_URL=https://api.ndahiconnect.net
ALLOWED_ADMIN_ORIGINS=https://admin.ndahiconnect.net
WEBAUTHN_RP_ID=admin.ndahiconnect.net
```

Update `API_URL=https://api.ndahiconnect.net` on both frontend services as well. Redeploy all three services, verify CORS and login, then enroll new production passkeys on `admin.ndahiconnect.net`.

Finally, configure Flutterwave to send signed webhooks to:

```text
https://api.ndahiconnect.net/api/webhooks/flutterwave
```

After DNS verification, the Render-provided admin subdomain can be disabled to ensure passkeys and administrator traffic use only the production hostname.

## Which changes deploy which service (#676)

Each web service in `render.yaml` has a `buildFilter` with `ignoredPaths`. A merge that changes only ignored files does not build or deploy that service. The lists live in `lib/deploy-filters.mjs`; `test/deploy-filters.test.mjs` keeps `render.yaml` the same and fails if a service ignores a file it loads.

| Change | Deploys |
| --- | --- |
| `docs/`, `test/`, any `*.md`, `.github/`, `.claude/`, `monitoring/` | nothing |
| `customer-app/`, `customer-app-v2/` | portal |
| `admin-app-v2/` | admin |
| `admin-app/` | admin and the API (the API prints voucher slips with `admin-app/voucher-slip.js`) |
| `store-app/` | store |
| `server.mjs`, `migrations/`, `routeros/`, `backups/` | the API |
| `static-server.mjs` | portal, admin and store |
| `lib/`, `shared-app/`, `scripts/`, `package.json`, `package-lock.json`, anything not listed | all four |

Nothing is listed as an included path, so a new folder deploys everything until someone decides otherwise. `render.yaml` itself is always processed by Render. A manual deploy ignores the filter. The two cron jobs are unchanged.

The deployment smoke checks follow this. After a deploy, the sites are matched by the hash of the files they serve, so a site that was not rebuilt still matches. The API names its commit; when it is on an earlier commit and nothing it is built from changed since, the check passes and says "the API stays on …". A merge that deploys nothing starts no smoke check, because Render reports no deployment.

Not yet seen on Render: a documentation-only merge building nothing, and a one-site merge building one service. Check both on the first merges after this one.
