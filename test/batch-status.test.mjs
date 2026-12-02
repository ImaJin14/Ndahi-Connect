import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { linkedIssues, checksState, changesRequested, itemStatus, batchVerdict, summarise, render, tableCell, newerRunStarted, PLAN_FILE, rateLimited, collect, unplanned } from "../scripts/batch-status.mjs";

const plan = JSON.parse(readFileSync(PLAN_FILE, "utf8"));

test("the plan: batches of 5 at most, every issue once, numbered in order", () => {
  const seen = new Set();
  plan.batches.forEach((b, i) => {
    assert.equal(b.batch, i);
    assert.ok(b.items.length >= 1 && b.items.length <= plan.size, `batch ${i} size`);
    for (const it of b.items) { assert.ok(!seen.has(it.issue), `#${it.issue} twice`); seen.add(it.issue); }
  });
  // a PR may only build on an earlier item of the same batch
  for (const b of plan.batches) b.items.forEach((it, k) => {
    if (!it.base) return;
    const n = Number(it.base.slice(1));
    assert.ok(b.items.slice(0, k).some((x) => x.issue === n), `#${it.issue} builds on ${it.base} outside its batch or later`);
  });
});

test("every design screen is in the plan", () => {
  const screens = readdirSync(new URL("../docs/redesign/screens/", import.meta.url)).filter((f) => f.endsWith(".dc.html") && !f.startsWith("Brochure")).map((f) => f.slice(0, -8)); // brochure boards are documents (#434), not screens
  const titles = plan.batches.flatMap((b) => b.items.map((it) => it.title)).join("\n");
  const missing = screens.filter((s) => !new RegExp(`: ${s} —`).test(titles));
  assert.deepEqual(missing, []);
});

test("linked issues", () => {
  assert.deepEqual(linkedIssues("Closes #338. Also fixes #12 and resolves #9; see #4"), [338, 12, 9]);
});

test("checks: latest run per name, own job ignored", () => {
  const t = (name, status, conclusion, started_at) => ({ name, status, conclusion, started_at });
  assert.equal(checksState([]).state, "pending");
  assert.equal(checksState([t("ci", "completed", "failure", "2026-01-01"), t("ci", "completed", "success", "2026-01-02")]).state, "green");
  assert.equal(checksState([t("ci", "completed", "success", "1"), t("Merge batches", "in_progress", null, "2")]).state, "green");
  assert.deepEqual(checksState([t("Screen matches the design", "completed", "failure", "1")]).failing, ["Screen matches the design"]);
  assert.equal(checksState([t("ci", "in_progress", null, "1")]).state, "pending");
});

test("reviews: a later approval clears a change request", () => {
  const r = (login, state) => ({ user: { login }, state });
  assert.equal(changesRequested([r("a", "CHANGES_REQUESTED")]), true);
  assert.equal(changesRequested([r("a", "CHANGES_REQUESTED"), r("a", "COMMENTED"), r("a", "APPROVED")]), false);
});

test("item status", () => {
  const ok = { pr: 1, open: true, merged: false, draft: false, mergeable: true, checks: { state: "green", failing: [] }, changes: false };
  assert.equal(itemStatus({ pr: null }).status, "todo");
  assert.equal(itemStatus(ok).status, "ready");
  assert.equal(itemStatus({ ...ok, draft: true }).status, "working");
  assert.equal(itemStatus({ ...ok, mergeable: false }).why, "merge conflicts");
  assert.equal(itemStatus({ ...ok, merged: true, open: false }).status, "merged");
});

test("batch verdicts, the not-before date, and working too far ahead", () => {
  const st = (s) => ({ status: s });
  assert.equal(batchVerdict({}, [st("merged"), st("ready")]).state, "ready");
  assert.equal(batchVerdict({}, [st("merged"), st("working")]).text, "1 of 2 correct");
  assert.equal(batchVerdict({ notBefore: "2026-12-01" }, [st("ready")], new Date("2026-11-28")).state, "waiting");
  assert.equal(batchVerdict({ notBefore: "2026-12-01" }, [st("ready")], new Date("2026-12-02")).state, "ready");
  const v = [{ state: "merged" }, { state: "open" }, { state: "open" }, { state: "open" }];
  const s = summarise({ maxOpenBatches: 2 }, v, [{ batch: 2, pr: 7 }, { batch: 3, pr: 9 }]);
  assert.equal(s.current, 1);
  assert.deepEqual(s.early.map((x) => x.pr), [9]);
});

test("render names the current batch", () => {
  const rows = plan.batches.flatMap((b) => b.items.map((it) => ({ batch: b.batch, issue: it.issue, title: it.title, status: b.batch === 0 ? "merged" : "todo", why: "" })));
  const { markdown, summary } = render(plan, rows, new Date("2026-11-24"));
  assert.equal(summary.current, 1);
  assert.match(markdown, /\*\*Now:\*\* batch 1/);
});

test("titles in the status table escape backslashes before pipes", () => {
  assert.equal(tableCell("a | b"), "a \\| b");
  assert.equal(tableCell("ends with \\"), "ends with \\\\", "a trailing backslash can't escape the cell's closing pipe");
  assert.equal(tableCell("x \\| y"), "x \\\\\\| y");
});

// #454: production deploys a commit only when all of its checks pass
// (render.yaml, autoDeployTrigger: checksPass), and Merge batches runs report on
// main's head, so they must never end cancelled.
test("Merge batches runs are never cancelled, so none keeps a merged commit out of production", () => {
  const workflow = readFileSync(new URL("../.github/workflows/merge-batches.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^\s*concurrency\s*:/m);
  assert.doesNotMatch(workflow, /cancel-in-progress\s*:\s*true/);
  assert.match(workflow, /^\s*actions:\s*read\s*$/m, "the newest-run check lists this workflow's runs");
});

test("only the newest Merge batches run rewrites the tracking issue", () => {
  const runs = [{ run_number: 40 }, { run_number: 42 }, { run_number: 41 }];
  assert.equal(newerRunStarted(runs, 42), false);
  assert.equal(newerRunStarted(runs, "41"), true);
  assert.equal(newerRunStarted(runs, 43), false);
  assert.equal(newerRunStarted([], 7), false);
  assert.equal(newerRunStarted(runs, undefined), false, "outside Actions there is no run number: always write");
});

test("owner tasks count as done when their issue is closed, and need no PR", () => {
  assert.equal(itemStatus({ owner: true, issueClosed: false }).status, "todo");
  assert.equal(itemStatus({ owner: true, issueClosed: true }).status, "done");
  assert.equal(batchVerdict({}, [{ status: "done" }, { status: "merged" }]).state, "merged");
  assert.equal(batchVerdict({}, [{ status: "done" }, { status: "ready" }]).state, "ready");
});

// A rate-limited run skips instead of failing: a failed report keeps a merged
// commit out of production (render.yaml deploys only when all checks pass; #319).
test("GitHub's rate limit is told apart from other refusals", () => {
  assert.equal(rateLimited(403, '{"message":"API rate limit exceeded for installation."}'), true);
  assert.equal(rateLimited(429, "Too many requests", "0"), true);
  assert.equal(rateLimited(403, "{}", "0"), true);
  assert.equal(rateLimited(403, '{"message":"Resource not accessible by integration"}', "4999"), false);
  assert.equal(rateLimited(404, "rate limit"), false);
  assert.equal(rateLimited(500, "API rate limit exceeded"), false);
});

// The report's GitHub calls share the Actions token's hourly limit with CodeQL
// and secret scanning: a merged PR costs no call beyond the PR list.
test("only open PRs are fetched one by one; merged ones come from the list", async (t) => {
  const saved = { fetch: globalThis.fetch, actions: process.env.GITHUB_ACTIONS, token: process.env.GITHUB_TOKEN };
  t.after(() => { globalThis.fetch = saved.fetch; process.env.GITHUB_ACTIONS = saved.actions; process.env.GITHUB_TOKEN = saved.token; if (saved.actions === undefined) delete process.env.GITHUB_ACTIONS; if (saved.token === undefined) delete process.env.GITHUB_TOKEN; });
  process.env.GITHUB_ACTIONS = "true"; process.env.GITHUB_TOKEN = "test";
  const calls = [];
  const pulls = [
    { number: 10, state: "closed", merged_at: "2026-11-01T00:00:00Z", draft: false, body: "Closes #1", created_at: "2026-11-01T00:00:00Z", head: { sha: "a" } },
    { number: 11, state: "open", merged_at: null, draft: false, body: "Closes #2", created_at: "2026-11-02T00:00:00Z", head: { sha: "b" } },
  ];
  globalThis.fetch = async (url) => {
    const route = String(url).replace("https://api.github.com/", ""); calls.push(route);
    const body = route.startsWith("repos/o/r/pulls?") ? pulls : route === "repos/o/r/pulls/11" ? { ...pulls[1], mergeable: true }
      : route.includes("/check-runs") ? { check_runs: [{ name: "verify", status: "completed", conclusion: "success" }] } : route.endsWith("/reviews?per_page=100") ? [] : null;
    return new Response(JSON.stringify(body), { status: body === null ? 404 : 200 });
  };
  const rows = await collect({ batches: [{ batch: 1, name: "One", items: [{ issue: 1, title: "A" }, { issue: 2, title: "B" }, { issue: 3, title: "C" }] }] }, "o/r");
  assert.deepEqual(rows.map((r) => [r.issue, r.pr, r.status]), [[1, 10, "merged"], [2, 11, rows[1].status], [3, null, "todo"]]);
  assert.deepEqual(calls, ["repos/o/r/pulls?state=all&per_page=100&page=1", "repos/o/r/pulls/11", "repos/o/r/commits/b/check-runs?per_page=100", "repos/o/r/pulls/11/reviews?per_page=100"]);
});

test("open issues outside the plan", () => {
  const p = { outsidePlan: [9], batches: [{ batch: 0, name: "A", items: [{ issue: 1, title: "One" }] }] };
  const issues = [
    { number: 1, title: "One", state: "open" },
    { number: 4, title: "Four", state: "open" },
    { number: 3, title: "Three", state: "open" },
    { number: 5, title: "A PR", state: "open", pull_request: {} },
    { number: 9, title: "Tracker", state: "open" },
    { number: 7, title: "Closed", state: "closed" }
  ];
  assert.deepEqual(unplanned(p, issues), [{ number: 3, title: "Three" }, { number: 4, title: "Four" }]);
  const md = render(p, [], new Date("2026-12-02"), unplanned(p, issues)).markdown;
  assert.match(md, /\*\*⚠ Not in the plan:\*\* #3 Three · #4 Four/);
  assert.doesNotMatch(render(p, [], new Date("2026-12-02")).markdown, /Not in the plan/);
});

test("the issues outside the plan are not in a batch", () => {
  const planned = new Set(plan.batches.flatMap((b) => b.items.map((it) => it.issue)));
  assert.ok(Array.isArray(plan.outsidePlan) && plan.outsidePlan.length > 0);
  for (const n of plan.outsidePlan) assert.ok(!planned.has(n), `#${n} is outside the plan and in a batch`);
});
