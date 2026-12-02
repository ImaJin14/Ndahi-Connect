// The periodic workers start apart and report each pass (#675).
import test from "node:test";
import assert from "node:assert/strict";
import client from "@prometheus-io/client";
import { createWorkerSchedule, WORKER_OFFSETS_MS } from "../lib/worker-schedule.mjs";
import { createServiceMetrics } from "../lib/service-metrics.mjs";

// A clock the test moves by hand.
function fakeTimers() {
  let now = 0, id = 0; const timers = new Map();
  const add = (fn, ms, repeat) => { const handle = { id: ++id, unref() { handle.unrefd = true; } }; timers.set(handle.id, { fn, at: now + ms, ms, repeat, handle }); return handle; };
  return { setTimer: (fn, ms) => add(fn, ms, false), setRepeating: (fn, ms) => add(fn, ms, true), clearTimer: (h) => timers.delete(h?.id), clearRepeating: (h) => timers.delete(h?.id),
    pending: () => timers.size, handles: () => [...timers.values()].map((t) => t.handle),
    advance(ms) { const end = now + ms; for (;;) { const next = [...timers.values()].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]; if (!next) break; now = next.at; if (next.repeat) next.at += next.ms; else timers.delete(next.handle.id); next.fn(now); } now = end; },
    now: () => now };
}
const quiet = { eventLoopDelay: () => ({ enable() {}, disable() {}, max: 0 }) };

test("the six 30-second workers never fire in the same instant, nor do the others in a minute", () => {
  const timers = fakeTimers(), fired = [];
  const workers = createWorkerSchedule({ ...timers, ...quiet, clock: timers.now });
  const half = ["housekeeping", "network_setup", "billing", "security_alerts", "payment_webhooks", "emails"];
  for (const name of half) workers.every(name, () => { fired.push([timers.now(), name]); }, 30000);
  for (const [name, ms] of [["store", 15000], ["usage_alerts", 15000], ["router_queue", 15000], ["home", 5000], ["service_monitor", 60000], ["service_health", 60000], ["device_places", 60000], ["payment_reconciliation", 300000], ["router_reconciliation", 300000], ["usage_sync", 60000]])
    workers.every(name, () => { fired.push([timers.now(), name]); }, ms);
  assert.equal(timers.handles().every((h) => h.unrefd), true, "a timer never keeps the process alive");
  timers.advance(180000);
  assert.equal(timers.handles().every((h) => h.unrefd), true);
  const at = new Map();
  for (const [time, name] of fired) at.set(time, [...(at.get(time) || []), name]);
  assert.deepEqual([...at.values()].filter((names) => names.length > 1), [], "no two workers share a tick");
  // Each still runs every interval: the 30-second ones five or six times in three minutes.
  for (const name of half) assert.ok([5, 6].includes(fired.filter(([, n]) => n === name).length), name);
  assert.deepEqual(half.map((name) => WORKER_OFFSETS_MS[name]), [0, 5000, 10000, 15000, 20000, 25000]);
  // Its first pass comes one interval after its start, as a plain timer's would.
  assert.equal(fired.find(([, n]) => n === "billing")[0], 40000);
  workers.stop();
  assert.equal(timers.pending(), 0);
});

test("stopping before a worker's start time leaves nothing running", () => {
  const timers = fakeTimers(), workers = createWorkerSchedule({ ...timers, ...quiet });
  let ran = 0;
  workers.every("billing", () => { ran++; }, 30000);
  workers.stop();
  timers.advance(120000);
  assert.equal(ran, 0); assert.equal(timers.pending(), 0);
});

test("each pass reports its time and the longest pause, by worker, and a long pause is logged", async () => {
  const registry = new client.Registry(), metrics = createServiceMetrics({ registry, enabled: true }), warnings = [];
  let now = 0, pauseNs = 0;
  const workers = createWorkerSchedule({ metrics, logger: { warn: (event, fields) => warnings.push([event, fields]) }, clock: () => now,
    eventLoopDelay: () => ({ enable() {}, disable() {}, get max() { return pauseNs; } }) });
  // 40 ms pass with a 260 ms reading: the 10 ms sampling interval is not a pause.
  await workers.now("billing", async () => { now += 40; pauseNs = 260e6; });
  await workers.now("housekeeping", async () => { now += 5; pauseNs = 12e6; });
  // A pass that throws is still measured, and the error still reaches the caller.
  await assert.rejects(workers.now("billing", async () => { now += 20; pauseNs = 30e6; throw Error("database away"); }), /database away/);
  const text = await registry.metrics();
  assert.match(text, /ndahi_worker_pass_seconds_count\{worker="billing"\} 2/);
  assert.match(text, /ndahi_worker_pass_seconds_sum\{worker="billing"\} 0\.06/);
  assert.match(text, /ndahi_worker_longest_pause_seconds\{worker="billing"\} 0\.25/);
  assert.match(text, /ndahi_worker_longest_pause_seconds\{worker="housekeeping"\} 0\.002/);
  assert.match(text, /ndahi_worker_pause_seconds_bucket\{le="0\.3",worker="billing"\} 2/);
  assert.deepEqual(warnings, [["worker.pause", { worker: "billing", pauseMs: 250, passMs: 40 }]]);
});

test("with metrics off, workers run the same", async () => {
  const metrics = createServiceMetrics({ registry: new client.Registry(), enabled: false });
  let ran = 0;
  await createWorkerSchedule({ metrics, ...quiet }).now("billing", async () => { ran++; });
  assert.equal(ran, 1);
});
