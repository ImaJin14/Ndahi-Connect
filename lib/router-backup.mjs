// Router configuration backups (#120). Once a day the router queue asks the
// saved RouterOS router for `/export terse`; the text is cleaned, sealed with
// NETWORK_CONFIG_KEY and kept beside the state (never in it), newest first.
// The owner downloads one to paste into a reset router's terminal; NDAHI then
// puts every voucher back itself (router reconciliation, "missing on router").
import { createHash, randomUUID } from "node:crypto";
import { seal, unseal } from "./network-secrets.mjs";
import { enqueueRouterCommand } from "./router-queue.mjs";
import { readRows } from "./store-selection.mjs";

export const BACKUPS_KEPT = 14;
export const backupHours = (env = {}) => {
  const hours = Number(env.ROUTER_BACKUP_HOURS ?? 24);
  return Number.isFinite(hours) && hours >= 0 ? Math.min(hours, 24 * 30) : 24;
};

// What NDAHI writes and rewrites itself, from the database: voucher users and
// their expiry schedules, bundle speed queues and Home router users. Restoring
// an old copy of them would bring back ended vouchers, and they hold customers'
// voucher codes, so a backup leaves them out.
const MANAGED = [/comment="?ndahi:voucher:/, /name="?ndahi-expiry-/, /comment="?ndahi:speed:/, /name="?ndahi-speed-/, /name="?nhd_/];
// Values that must never leave the router, should an export show them anyway.
const SECRET = /\b(password|secret|private-key|preshared-key|pre-shared-key|wpa-pre-shared-key|wpa2-pre-shared-key|authentication-key|passphrase|key)=("(?:[^"\\]|\\.)*"|\S+)/g;

// `/export terse` writes one command per line; a line ending in a backslash
// continues on the next.
export function cleanExport(text) {
  const lines = [], removed = { managed: 0, secrets: 0 };
  let current = "";
  for (const raw of String(text || "").replace(/\r\n?/g, "\n").split("\n")) {
    current += current ? raw.replace(/^\s+/, "") : raw;
    if (current.endsWith("\\")) { current = current.slice(0, -1); continue; }
    if (MANAGED.some((pattern) => pattern.test(current))) removed.managed++;
    else lines.push(current.replace(SECRET, (_, name) => { removed.secrets++; return `${name}="<removed>"`; }));
    current = "";
  }
  if (current) lines.push(current);
  return { text: lines.join("\n").trim() + "\n", removed };
}

// Seals and keeps one export, then trims to the newest BACKUPS_KEPT.
export async function saveRouterBackup({ store, env, text, now = () => new Date(), revision = "" }) {
  if (!store.backups) throw Error("This store cannot keep router backups.");
  // RouterOS can return the other sections even when one menu timed out.
  // Do not present that partial export as a restorable backup.
  if (/^\s*#\s*error exporting\b/im.test(String(text || ""))) throw Object.assign(Error("The router could not export all of its configuration. Check the router and retry."), { permanent: true });
  const clean = cleanExport(text);
  if (!/^\/(?:interface|ip|system|user|routing|ipv6|queue|tool|certificate)\b/m.test(clean.text)) throw Object.assign(Error("The router's answer is not a configuration export."), { permanent: true });
  const at = now().toISOString(), bytes = Buffer.byteLength(clean.text);
  const backup = { id: `${at.slice(0, 10)}-${randomUUID().slice(0, 8)}`, at, bytes, revision,
    sha256: createHash("sha256").update(clean.text).digest("hex"), removed: clean.removed, sealed: seal({ text: clean.text }, env) };
  await store.backups.put(backup);
  await store.backups.prune(BACKUPS_KEPT);
  return backup;
}

export const backupView = ({ id, at, bytes, sha256, revision, removed }) => ({ id, at, bytes, sha256, routerRevision: revision || null,
  removed: { managedLines: removed?.managed ?? 0, secrets: removed?.secrets ?? 0 } });
export const backupText = (backup, env) => unseal(backup.sealed, env).text;
export const backupFilename = (backup) => `ndahi-router-${String(backup.at).slice(0, 16).replace(/[:T]/g, "-")}.rsc`;

// Queues an export when the saved live router has none from the last
// `hours` (24 by default). Runs beside router reconciliation.
export function createRouterBackupScheduler({ store, env = {}, now = () => new Date() }) {
  const id = "router:export_config:global";
  return async function schedule() {
    const hours = backupHours(env);
    if (!hours || !store.backups || !/^[a-fA-F0-9]{64}$/.test(env.NETWORK_CONFIG_KEY || "")) return { queued: false };
    const setup = await readRows(store, [{ settings: ["networkSetup"] }]);
    if (setup.networkSetup?.runtimeRouterEnabled !== true || setup.networkSetup.connections?.router?.mode !== "live") return { queued: false };
    const [latest] = await store.backups.list();
    if (latest && +now() - Date.parse(latest.at) < hours * 36e5) return { queued: false };
    return store.transaction((s) => {
      const command = s.routerCommands.find((c) => c.id === id);
      if (["queued", "processing", "retry", "dead_letter"].includes(command?.status)) return { queued: false };
      enqueueRouterCommand(s, { action: "export_config" }, now);
      return { queued: true };
    }, { load: [{ rows: { routerCommands: { id: [id] } } }] });
  };
}
