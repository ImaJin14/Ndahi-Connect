import { recordedCollectionsByDay, insightsDataAvailability } from "../insights.mjs";
import { hourlyDeviceCounts, funnelCounts, accessPointLoadAvailability } from "../insights-recording.mjs";
import { insightsSummary } from "../insights-summary.mjs";
import { json } from "./http.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { rewardMetrics } from "../rewards.mjs";
import { networkUsage } from "../usage-report.mjs";
import { purchasedPlan } from "./state.mjs";

// The administrative router must authenticate the session before invoking this
// handler. Explicit dates avoid implying that incomplete historical data is a
// complete financial report.
export function createInsightsRoutes({ env = {}, clock = () => new Date() } = {}) {
  return async function (req, res, url, { s, role }) {
    if (req.method !== "GET" || url.pathname !== "/api/admin/insights") return NOT_HANDLED;
    res.setHeader("cache-control", "no-store");
    // Owner-only, as issue #262 sets out unless the owner decides otherwise.
    // Auditors read it too (#665), without the customers' names in Top users.
    if (!["owner", "auditor"].includes(role))
      return json(res, 403, { error: "Your role does not permit financial reports." });
    const from = url.searchParams.get("from"), to = url.searchParams.get("to");
    if (!from || !to || url.searchParams.getAll("from").length !== 1 || url.searchParams.getAll("to").length !== 1)
      return json(res, 400, { error: "Choose a valid reporting period." });
    try {
      const collections = recordedCollectionsByDay(s, { from, to }), devices = hourlyDeviceCounts(s, { from, to }), funnel = funnelCounts(s, { from, to });
      // The screen's figures, each beside the previous period (AdminInsights, #382).
      const summary = insightsSummary(s, { from, to, now: clock() });
      // Rewards (#526): the outstanding points (an estimated XAF liability) and redemptions per month.
      const { outstandingPoints, outstandingXaf, redemptionsByMonth } = rewardMetrics(s, clock());
      // Data used (#621): the network per day, the period before, and the five customers who used the most.
      const usage = networkUsage(s, { from, to }, { planName: (v) => purchasedPlan(s, v)?.name || null });
      if (role === "auditor") usage.top = (usage.top || []).map((row) => ({ ...row, customerId: null, name: null }));
      return json(res, 200, { collections, devices, funnel, summary, usage, rewards: { outstandingPoints, outstandingXaf, redemptionsByMonth },
        availability: insightsDataAvailability({ devices, funnel, accessPointLoad: accessPointLoadAvailability(env) }) });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return json(res, 400, { error: "Choose a valid period of at most 92 days." });
    }
  };
}
