import { parseFeeRule } from "./payment-fees.mjs";
import { cardPassErrors } from "./card-payment-pass.mjs";
import { cardPaymentsEnabled } from "./card-payments.mjs";
const placeholder = /(replace|change-me|example|development|localhost|2468)/i;

function requireValue(env, name, errors) {
  const value = String(env[name] || "").trim();
  if (!value || placeholder.test(value)) errors.push(`${name} must be configured`);
  return value;
}

function requireHttps(env, name, errors) {
  const value = requireValue(env, name, errors);
  if (value && !/^https:\/\//i.test(value)) errors.push(`${name} must use HTTPS`);
}

export function productionConfigErrors(env = process.env) {
  if (env.NODE_ENV !== "production") return [];
  const errors = [];
  requireValue(env, "DATABASE_URL", errors);
  for (const name of [
    "CUSTOMER_SESSION_SECRET",
    "ADMIN_SESSION_SECRET",
    "SECRET_PEPPER",
  ]) {
    const value = requireValue(env, name, errors);
    if (value && value.length < 32) errors.push(`${name} must be at least 32 characters`);
  }
  for (const [current, previous] of [
    ["CUSTOMER_SESSION_SECRET", "CUSTOMER_SESSION_SECRET_PREVIOUS"],
    ["ADMIN_SESSION_SECRET", "ADMIN_SESSION_SECRET_PREVIOUS"],
    ["SECRET_PEPPER", "SECRET_PEPPER_PREVIOUS"],
  ]) {
    const value = String(env[previous] || "").trim();
    if (value && value.length < 32) errors.push(`${previous} must be at least 32 characters`);
    if (value && value === String(env[current] || "").trim()) {
      errors.push(`${previous} must differ from ${current}`);
    }
  }
  const bootstrapCredential = env.ADMIN_BOOTSTRAP_PASSWORD || env.ADMIN_BOOTSTRAP_PIN || env.ADMIN_PIN;
  if (!bootstrapCredential) {
    errors.push("ADMIN_BOOTSTRAP_PASSWORD or ADMIN_BOOTSTRAP_PIN is required");
  } else if (env.ADMIN_BOOTSTRAP_PASSWORD && env.ADMIN_BOOTSTRAP_PASSWORD.length < 14 && !env.ADMIN_BOOTSTRAP_PIN && !env.ADMIN_PIN) {
    errors.push("ADMIN_BOOTSTRAP_PASSWORD must be at least 14 characters");
  } else if ((env.ADMIN_BOOTSTRAP_PIN || env.ADMIN_PIN) && String(env.ADMIN_BOOTSTRAP_PIN || env.ADMIN_PIN).length < 4) {
    errors.push("ADMIN_BOOTSTRAP_PIN must be at least 4 characters");
  }
  requireValue(env, "ADMIN_USERNAME", errors);
  requireValue(env, "WEBAUTHN_RP_ID", errors);
  requireValue(env, "CUSTOMER_WEBAUTHN_RP_ID", errors);
  for (const name of ["CUSTOMER_APP_URL", "ADMIN_APP_URL", "API_URL"]) {
    requireHttps(env, name, errors);
  }
  if (env.STORE_APP_URL) {
    try { const store = new URL(env.STORE_APP_URL); if (store.protocol !== "https:" || store.origin !== env.STORE_APP_URL) throw Error(); }
    catch { errors.push("STORE_APP_URL must be an exact HTTPS origin"); }
  }
  const origins = String(env.ALLOWED_ADMIN_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!origins.length || origins.some((origin) => !/^https:\/\//i.test(origin))) {
    errors.push("ALLOWED_ADMIN_ORIGINS must contain only explicit HTTPS origins");
  }
  if (env.SESSION_COOKIE_SECURE !== "true") errors.push("SESSION_COOKIE_SECURE must be true");
  if (env.MIKROTIK_MODE !== "live") errors.push("MIKROTIK_MODE must be live");
  if (env.NETWORK_ROUTER_SOURCE !== "saved") {
    requireHttps(env, "MIKROTIK_API_URL", errors);
    requireValue(env, "MIKROTIK_USER", errors);
    requireValue(env, "MIKROTIK_PASSWORD", errors);
  }
  if (env.NETWORK_ROUTER_SOURCE === "saved" || env.NETWORK_OMADA_SOURCE === "saved" || env.NETWORK_PROVISIONING_ENABLED === "true") {
    if (!/^[a-fA-F0-9]{64}$/.test(env.NETWORK_CONFIG_KEY || "")) errors.push("NETWORK_CONFIG_KEY must be a 32-byte hexadecimal key");
    const managementOrigins = String(env.NETWORK_ALLOWED_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean);
    if (!managementOrigins.length || managementOrigins.some((v) => { try { const u = new URL(v); return u.protocol !== "https:" || u.origin !== v; } catch { return true; } })) errors.push("NETWORK_ALLOWED_ORIGINS must list explicit HTTPS origins");
  }
  // Standalone access points have no controller; the operator declares that
  // explicitly so a forgotten controller configuration still fails here.
  if (!["live", "standalone"].includes(env.OMADA_MODE)) errors.push("OMADA_MODE must be live or standalone");
  if (env.OMADA_MODE === "standalone") {
    if (env.NETWORK_OMADA_SOURCE === "saved") errors.push("NETWORK_OMADA_SOURCE=saved requires OMADA_MODE=live");
  } else if (env.NETWORK_OMADA_SOURCE !== "saved") {
    requireHttps(env, "OMADA_API_URL", errors);
    requireValue(env, "OMADA_API_TOKEN", errors);
  }
  if (!["mesomb", "flutterwave", "live"].includes(env.PAYMENT_MODE)) {
    errors.push("PAYMENT_MODE must be mesomb or flutterwave");
  }
  if (env.PAYMENT_MODE === "mesomb") {
    requireValue(env, "MESOMB_APPLICATION_KEY", errors);
    requireValue(env, "MESOMB_ACCESS_KEY", errors);
    requireValue(env, "MESOMB_SECRET_KEY", errors);
    requireValue(env, "MESOMB_WEBHOOK_SECRET", errors);
  } else {
    requireHttps(env, "FLW_API_URL", errors);
    requireValue(env, "FLW_SECRET_KEY", errors);
    requireValue(env, "FLW_SECRET_HASH", errors);
  }
  // Card payments go through Flutterwave whatever takes Mobile Money
  // (lib/card-payments.mjs), and are never sold without a verified fee.
  if (env.CARD_PAYMENTS !== undefined && env.CARD_PAYMENTS !== "" && !["on", "off"].includes(env.CARD_PAYMENTS)) {
    errors.push("CARD_PAYMENTS must be on or off");
  }
  if (env.CARD_PAYMENTS === "on") {
    requireHttps(env, "FLW_API_URL", errors);
    requireValue(env, "FLW_SECRET_KEY", errors);
    requireValue(env, "FLW_SECRET_HASH", errors);
    if (!parseFeeRule(env.PAYMENT_FEE_CARD)) errors.push("PAYMENT_FEE_CARD must be a valid fee rule while CARD_PAYMENTS=on");
    requireHttps(env, "CUSTOMER_APP_URL", errors);
  }
  // The short Wi-Fi pass for the card page (lib/card-payment-pass.mjs).
  errors.push(...cardPassErrors(env));
  if (env.PERFORMANCE_METRICS_ENABLED === "true") {
    const token = requireValue(env, "METRICS_BEARER_TOKEN", errors);
    if (token && token.length < 32) errors.push("METRICS_BEARER_TOKEN must be at least 32 characters");
  }
  if (env.EMAIL_MODE !== "live") errors.push("EMAIL_MODE must be live");
  requireHttps(env, "EMAIL_API_URL", errors);
  requireValue(env, "EMAIL_API_KEY", errors);
  requireValue(env, "EMAIL_FROM", errors);
  return [...new Set(errors)];
}

export function assertProductionConfig(env = process.env) {
  const errors = productionConfigErrors(env);
  if (errors.length) throw new Error(`Invalid production configuration:\n- ${errors.join("\n- ")}`);
}

export function enabledPaymentProviders(env = process.env) {
  if (env.PAYMENT_MODE === "mock" && env.NODE_ENV !== "production") return ["mock"];
  // Card payments add Flutterwave beside MeSomb (lib/card-payments.mjs).
  if (env.PAYMENT_MODE === "mesomb") return cardPaymentsEnabled(env) ? ["mesomb", "flutterwave"] : ["mesomb"];
  return ["live", "flutterwave"].includes(env.PAYMENT_MODE)
    ? ["flutterwave"]
    : [];
}
