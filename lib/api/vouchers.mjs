import { body, ip, json } from "./http.mjs";
import { redeemVoucher } from "../domain/vouchers.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { normalizeActivationCode } from "../security.mjs";
import { normalizeCameroonPhone as phone } from "../../shared-app/cameroon-phone.js";
export function createVoucherRoutes({ mutate, clock, generic, routerProcessor, customerScope }) {
  return async function (req, res, url) {
    if (req.method === "POST" && url.pathname === "/api/vouchers/redeem") {
      const i = await body(req);
      // The code's bundle, the number's customer and their bundles, the bundle's
      // network sessions and commands (#283 step 5).
      const ids = (rows, field) => rows.map((row) => row[field]);
      const load = [
        // Of the logs, only the wrong-code entries the limit counts; new entries need none of the rest.
        { rows: { vouchers: { code: [normalizeActivationCode(i.code)] }, customers: { phone: [phone(i.phone)] }, securityEvents: { type: ["redeem.failed"] },
          events: { id: [] }, auditLogs: { id: [] }, bundles: true },
          settings: ["networkSetup", "catalogue"] },
        (s) => ({ rows: { vouchers: { customerId: [...ids(s.customers, "id"), ...ids(s.vouchers, "customerId")] },
          customers: { id: ids(s.vouchers, "customerId") }, homeConnections: { customerId: ids(s.customers, "id") } } }),
        (s) => ({ rows: { sessions: { voucherId: ids(s.vouchers, "id") }, payments: { id: ids(s.vouchers, "paymentId") },
          routerCommands: { id: ids(s.vouchers, "id").map((id) => `router:sync_voucher:${id}`) } } }),
      ];
      const redeem = () => mutate(
        (s) => redeemVoucher(s, i, { clock, requester: { ip: ip(req), userAgent: req.headers?.["user-agent"] }, generic }),
        { scope: customerScope(i.phone), load },
      );
      let result = await redeem();
      const { routerCommandId } = result;
      if (routerCommandId) await routerProcessor.process(routerCommandId).catch(() => {});
      // A waiting bundle starts once the router confirms it (#747): look again,
      // once. Still unconfirmed, it hasn't started and the answer says so.
      if (result.startPending) result = await redeem();
      return json(res, result.status, result.body);
    }
    return NOT_HANDLED;
  };
}
