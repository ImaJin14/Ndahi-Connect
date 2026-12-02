// Router configuration backups (#120). Owners and operators see the list;
// only the owner downloads one (it is the router's whole configuration, less
// secrets) or asks for one now. The backups live beside the state, so the
// lists and files are read after the admin transaction commits (effects).
import { json } from "./http.mjs";
import { audit } from "./state.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { enqueueRouterCommand } from "../router-queue.mjs";
import { backupHours, backupText, backupView, backupFilename, BACKUPS_KEPT } from "../router-backup.mjs";

const PATH = "/api/admin/router-backups";

export function createRouterBackupRoutes({ clock }) {
  return async function (req, res, url, { s, role, effects }) {
    if (url.pathname !== PATH && !url.pathname.startsWith(PATH + "/")) return NOT_HANDLED;
    if (!["owner", "operator"].includes(role)) return json(res, 403, { error: "Your role does not permit router backups." });
    if (req.method === "GET" && url.pathname === PATH) {
      // What the page needs beside the copies (#627): whether a saved live router
      // exists, a backup asked for and not yet taken, and the last export that
      // failed (when, and the router's reason), from the queue's export command.
      const command = (s.routerCommands || []).find((c) => c?.id === "router:export_config:global");
      const waiting = ["queued", "processing", "retry"].includes(command?.status);
      effects.routerBackups = { list: true,
        router: s.networkSetup?.runtimeRouterEnabled === true && s.networkSetup.connections?.router?.mode === "live",
        pending: waiting && !command.lastError ? { at: command.queuedAt || command.at || null } : null,
        failure: command?.lastError ? { at: command.lastAttemptAt || command.processedAt || command.queuedAt || command.at || null, reason: String(command.lastError).slice(0, 240), retrying: waiting } : null };
      return;
    }
    if (role !== "owner") return json(res, 403, { error: "Only the owner can download or start router backups." });
    if (req.method === "POST" && url.pathname === PATH) {
      if (s.networkSetup?.runtimeRouterEnabled !== true || s.networkSetup.connections?.router?.mode !== "live")
        return json(res, 409, { error: "Back up needs the saved live router. Activate it in Network setup first." });
      const command = enqueueRouterCommand(s, { action: "export_config" }, clock);
      audit(s, "network.router_backup_requested", req, { commandId: command.id });
      effects.wakeRouter = true;
      return json(res, 202, { commandId: command.id, status: command.status });
    }
    const id = decodeURIComponent(url.pathname.slice(PATH.length + 1));
    if (req.method === "GET" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-f0-9]{8}$/.test(id)) {
      // Recorded before the file is read; a backup that's gone answers 404.
      audit(s, "network.router_backup_downloaded", req, { backupId: id });
      effects.routerBackups = { download: id };
      return;
    }
    return json(res, 404, { error: "Not found." });
  };
}

// After the transaction: the list, or one backup as a RouterOS script.
export async function answerRouterBackups(res, { store, env }, request) {
  res.setHeader("cache-control", "no-store");
  if (!store.backups) return json(res, 503, { error: "Router backups are unavailable on this store." });
  if (request.list) {
    const backups = (await store.backups.list()).map(backupView), failure = request.failure;
    // A failure older than the newest copy is over: that copy came after it.
    const lastFailure = failure && !(backups[0] && Date.parse(backups[0].at) >= Date.parse(failure.at)) ? failure : null;
    return json(res, 200, { backups, everyHours: backupHours(env), kept: BACKUPS_KEPT, router: request.router === true, pending: request.pending || null, lastFailure });
  }
  const backup = await store.backups.get(request.download);
  if (!backup) return json(res, 404, { error: "Backup not found." });
  let text;
  try { text = backupText(backup, env); } catch { return json(res, 409, { error: "This backup can't be opened with the current NETWORK_CONFIG_KEY." }); }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${backupFilename(backup)}"`,
    "x-content-type-options": "nosniff", "cache-control": "no-store" });
  return res.end(text);
}
