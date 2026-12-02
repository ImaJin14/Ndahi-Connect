// The API's periodic workers (#675, part of #617).
//
// Timers created together fire together: the six workers on a 30-second timer
// all ran in the same instant, on half a CPU, and every request then waiting
// felt it. Each worker now starts its timer a set time after the others, so no
// two share a tick, and each pass is measured: how long it took, and the
// longest the event loop was held up while it ran. The second is what a
// request feels; it is reported per worker so production can name the cause.
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

// When each worker's timer starts, in milliseconds after the server listens.
// The 30-second workers are 5 seconds apart; the others sit between them, so
// within any minute no two of these fire in the same instant.
export const WORKER_OFFSETS_MS = {
  housekeeping: 0, network_setup: 5000, billing: 10000, security_alerts: 15000, payment_webhooks: 20000, emails: 25000, payment_reconciliation: 13750,
  store: 2500, usage_alerts: 7500, service_monitor: 12500, service_health: 42500, device_places: 27500,
  home: 1250, router_queue: 3750, usage_sync: 8750, router_reconciliation: 17500, router_backup: 22500,
};
const SLOW_PAUSE_MS = 100;

export function createWorkerSchedule({ metrics = null, logger = null, setTimer = setTimeout, setRepeating = setInterval, clearTimer = clearTimeout, clearRepeating = clearInterval,
  eventLoopDelay = () => monitorEventLoopDelay({ resolution: 10 }), clock = () => performance.now() } = {}) {
  const starts = new Set(), repeats = new Set();
  let stopped = false;
  // One pass: its time, and the longest pause of the event loop while it ran.
  // Passes that overlap each see the same pause; apart, as scheduled, each has its own.
  async function measured(name, run) {
    const started = clock();
    let delay = null;
    try { delay = eventLoopDelay(); delay.enable(); } catch { delay = null; }
    try { return await run(); }
    finally {
      const seconds = Math.max(0, clock() - started) / 1000;
      let pauseMs = 0;
      if (delay) { delay.disable(); pauseMs = Number.isFinite(delay.max) ? Math.max(0, delay.max / 1e6 - 10) : 0; }
      metrics?.workerPass?.(name, seconds, pauseMs / 1000);
      if (pauseMs >= SLOW_PAUSE_MS) logger?.warn?.("worker.pause", { worker: name, pauseMs: Math.round(pauseMs), passMs: Math.round(seconds * 1000) });
    }
  }
  return {
    // Runs `run` every `intervalMs`, the first time `offsetMs` after now (plus one
    // interval, as a plain timer would). Never keeps the process alive.
    every(name, run, intervalMs, offsetMs = WORKER_OFFSETS_MS[name] ?? 0) {
      const pass = () => measured(name, run);
      const begin = () => {
        starts.delete(start);
        if (stopped) return;
        const repeat = setRepeating(pass, intervalMs);
        repeat.unref?.();
        repeats.add(repeat);
      };
      const start = setTimer(begin, Math.max(0, offsetMs) % intervalMs);
      start.unref?.();
      starts.add(start);
      return pass;
    },
    // A pass outside the timer (the one at start-up), measured the same way.
    now: (name, run) => measured(name, run),
    stop() {
      stopped = true;
      for (const start of starts) clearTimer(start);
      for (const repeat of repeats) clearRepeating(repeat);
      starts.clear(); repeats.clear();
    },
  };
}
