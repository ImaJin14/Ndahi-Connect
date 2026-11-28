// Server time per request (#283 step 1): how long the data layer took (loading
// and saving state, queries and locks: `db`) and the rest (`app`), sent as a
// Server-Timing header so a browser's network panel or a load test can split
// request time without server logs.
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

const storage = new AsyncLocalStorage();

// Runs a request with its own timing record.
export const withTiming = (fn) => storage.run({ db: 0 }, fn);

// The store reports time it spent for the current request (nothing outside one).
export function addDbTime(ms) {
  const timing = storage.getStore();
  if (timing && Number.isFinite(ms) && ms > 0) timing.db += ms;
}

// Times a store call, minus the time spent in the caller's own code inside it
// (`inner` reports that, for transactions that run a callback).
export async function timedStore(work) {
  const started = performance.now();
  let inner = 0;
  try {
    return await work(async (fn) => {
      const begun = performance.now();
      try { return await fn(); } finally { inner += performance.now() - begun; }
    });
  } finally {
    addDbTime(performance.now() - started - inner);
  }
}

const ms = (value) => Math.max(0, Math.round(value * 10) / 10);
// "db;dur=12.3, app;dur=4.5": `app` is everything else since the request began.
export function serverTimingValue(totalMs) {
  const db = storage.getStore()?.db || 0;
  return `db;dur=${ms(db)}, app;dur=${ms(totalMs - db)}`;
}
