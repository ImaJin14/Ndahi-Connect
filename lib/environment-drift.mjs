import { usageAlertConfigErrors } from "./usage-alerts.mjs";
import { parse } from "yaml";
import { productionConfigErrors } from "./config.mjs";
import { coverageConfigErrors } from "./coverage-access.mjs";
import { uiRolloutErrors } from "./ui-variant.mjs";

// Findings name keys and committed Blueprint values only; live values may be secrets.
const roles = { "start:api": "api", "start:customer": "customer", "start:admin": "admin", "start:store": "store" };
// UI rollout controls are changed in Render during a ramp or rollback, so the
// Blueprint value is the default rather than a pin (docs/operations/ui-rollout.md).
const tunable = new Set(["UI_V2_PERCENT", "UI_V2_OFF"]);

export function blueprintServices(text) {
  const services = new Map();
  for (const service of parse(text)?.services || []) {
    if (!service?.name) throw new Error("Every Blueprint service needs a name");
    if (services.has(service.name)) throw new Error(`Duplicate Blueprint service ${service.name}`);
    const env = new Map();
    for (const entry of service.envVars || []) {
      // Environment groups are managed outside this file, so their keys cannot be compared.
      if (entry?.fromGroup) continue;
      if (!entry?.key) throw new Error(`${service.name} has an environment entry without a key`);
      if (env.has(entry.key)) throw new Error(`${service.name} declares ${entry.key} more than once`);
      const source = "value" in entry ? "value"
        : entry.generateValue ? "generated"
          : entry.fromDatabase || entry.fromService ? "linked"
            : entry.sync === false ? "operator"
              : null;
      if (!source) throw new Error(`${service.name} declares ${entry.key} without a value source`);
      env.set(entry.key, { source, value: source === "value" ? String(entry.value) : undefined });
    }
    const script = String(service.startCommand || "").match(/npm run (start:\w+)/)?.[1];
    if (service.type === "web" && !roles[script]) throw new Error(`${service.name} has an unsupported web start command`);
    services.set(service.name, { name: service.name, role: roles[script], domains: service.domains || [], env });
  }
  return services;
}

const isOrigin = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
};

export function environmentDrift(name, services, env, blueprintName = "render.yaml") {
  const service = services.get(name);
  if (!service) return { errors: [`${blueprintName} does not declare a service named ${name}`], warnings: [], bootstrap: false };
  const errors = [], warnings = [];
  const bootstrap = service.role === "api" && env.BOOTSTRAP_MODE === "true";
  // Bootstrap mode is the declared setup phase: launch blockers and temporary hosts are reported, not fatal.
  const launch = bootstrap ? warnings : errors;
  const set = (key) => String(env[key] ?? "").trim() !== "";

  for (const [key, declared] of service.env) {
    if (tunable.has(key)) {
      // Invalid values are reported as errors below.
      if (!set(key) || env[key] === declared.value || uiRolloutErrors({ [key]: env[key] }).length) continue;
      // Sampling applies only to a customer portal kept on the v1 default.
      const sampled = service.role === "customer" && env.CUSTOMER_UI_DEFAULT === "v1";
      warnings.push(key === "UI_V2_PERCENT" && service.role === "admin"
        ? "UI_V2_PERCENT has no effect on the admin app; ADMIN_UI_DEFAULT controls its default"
        : key === "UI_V2_PERCENT" && !sampled
          ? "UI_V2_PERCENT has no effect while the customer portal defaults to v2; it samples only with CUSTOMER_UI_DEFAULT=v1"
          : `${key} differs from the ${blueprintName} default ${JSON.stringify(declared.value)}; expected only during a UI rollout`);
    } else if (declared.source === "value" && env[key] !== declared.value) {
      errors.push(env[key] === undefined
        ? `${key} is not set; ${blueprintName} expects ${JSON.stringify(declared.value)}`
        : `${key} differs from ${blueprintName} (expected ${JSON.stringify(declared.value)}); commit the change or restore the value`);
    } else if (["generated", "linked"].includes(declared.source) && !set(key)) {
      errors.push(`${key} is missing; Render should provide it from the Blueprint`);
    }
  }
  if (service.env.has("BOOTSTRAP_MODE") && !["true", "false"].includes(env.BOOTSTRAP_MODE)) {
    errors.push('BOOTSTRAP_MODE must be exactly "true" or "false"');
  }

  const roleOrigins = (role) => {
    const owners = [...services.values()].filter((other) => other.role === role);
    if (owners.length !== 1) return null;
    return owners[0].domains.map((domain) => `https://${domain}`);
  };
  const checkOrigin = (key, role, findings) => {
    if (!set(key)) return;
    if (!isOrigin(env[key])) return errors.push(`${key} must be an exact HTTPS origin with no path or trailing slash`);
    const expected = roleOrigins(role);
    if (expected?.length && !expected.includes(env[key])) {
      findings.push(`${key} does not match the ${role} service domains in ${blueprintName} (${expected.join(", ")})`);
    }
  };
  const checkRpId = (key, role) => {
    if (!set(key)) return;
    if (!/^[a-z0-9.-]+$/i.test(env[key])) return errors.push(`${key} must be a hostname with no scheme, port or path`);
    const hosts = (roleOrigins(role) || []).map((origin) => new URL(origin).hostname);
    if (hosts.length && !hosts.some((host) => host === env[key] || host.endsWith(`.${env[key]}`))) {
      launch.push(`${key} must match the ${role} service domains in ${blueprintName} or one of their parent domains`);
    }
  };

  // A wrong API coverage setting would allow off-network purchases or block all purchases.
  if (service.role === "api") errors.push(...coverageConfigErrors(env));
  // Phone screens only (owner, 2 Dec): unset is "phone" in production; anything else would be ignored silently.
  if (service.role === "customer" && set("CUSTOMER_LAYOUT") && !["phone", "responsive"].includes(env.CUSTOMER_LAYOUT)) {
    errors.push('CUSTOMER_LAYOUT must be exactly "phone" or "responsive" (unset is phone)');
  }
  // The support contact (owner, 2 Dec): a malformed value would quietly hide
  // Call, WhatsApp and email everywhere, so it blocks the deploy instead.
  if (service.role === "customer" && set("SUPPORT_PHONE") && !/^\+?[0-9 ()-]{6,24}$/.test(env.SUPPORT_PHONE)) {
    errors.push("SUPPORT_PHONE must be a phone number of digits, spaces, brackets or dashes, with an optional leading +");
  }
  if (service.role === "customer" && set("SUPPORT_EMAIL") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.SUPPORT_EMAIL)) {
    errors.push("SUPPORT_EMAIL must be one email address");
  }
  if (service.role === "api") {
    // Production-config messages start with the key name; skip keys already reported as drift.
    const reported = new Set(errors.map((message) => message.split(" ")[0]));
    for (const error of productionConfigErrors(env)) if (!reported.has(error.split(" ")[0])) launch.push(error);
    errors.push(...usageAlertConfigErrors(env));
    // Bundle speed limits (#263) and IPv6 for Personal Unlimited (#443) apply
    // only with exactly "on"; "true" or "On" would leave them off without saying so.
    if (set("VOUCHER_CODE_CONNECT") && !["on", "off"].includes(env.VOUCHER_CODE_CONNECT)) {
      errors.push('VOUCHER_CODE_CONNECT must be exactly "on" or "off" (unset is off)');
    }
    if (set("ROUTER_SPEED_LIMITS") && !["on", "off"].includes(env.ROUTER_SPEED_LIMITS)) {
      errors.push('ROUTER_SPEED_LIMITS must be exactly "on" or "off" (unset is off)');
    }
    if (set("ROUTER_IPV6_PERSONAL") && !["on", "off"].includes(env.ROUTER_IPV6_PERSONAL)) {
      errors.push('ROUTER_IPV6_PERSONAL must be exactly "on" or "off" (unset is off)');
    }
    checkOrigin("CUSTOMER_APP_URL", "customer", launch);
    checkOrigin("ADMIN_APP_URL", "admin", launch);
    checkOrigin("STORE_APP_URL", "store", launch);
    checkOrigin("API_URL", "api", launch);
    const admins = String(env.ALLOWED_ADMIN_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean);
    const expected = roleOrigins("admin");
    if (admins.some((origin) => !isOrigin(origin))) {
      errors.push("ALLOWED_ADMIN_ORIGINS must list exact HTTPS origins with no path or trailing slash");
    } else if (expected?.length && admins.some((origin) => !expected.includes(origin))) {
      launch.push(`ALLOWED_ADMIN_ORIGINS includes an origin outside the admin service domains in ${blueprintName} (${expected.join(", ")})`);
    }
    checkRpId("WEBAUTHN_RP_ID", "admin");
    checkRpId("CUSTOMER_WEBAUTHN_RP_ID", "customer");
  } else if (service.role === "customer" || service.role === "admin" || service.role === "store") {
    // The static server refuses to start with these errors, so stop the deploy first.
    if (service.role !== "store") errors.push(...uiRolloutErrors(env, service.role));
    // A frontend without API_URL silently falls back to localhost.
    if (!set("API_URL")) errors.push("API_URL is missing; the frontend would call localhost");
    // Frontends cannot see the API's bootstrap phase, so a temporary API host stays a warning.
    checkOrigin("API_URL", "api", warnings);
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)], bootstrap };
}
