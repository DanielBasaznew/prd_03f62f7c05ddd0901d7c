import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers.js";

function baseHandlers(extra = {}) {
  return {
    kitchen_get_cutoffs: () => ({
      tz: "Europe/Dublin",
      cutoffs: {
        tuesday: { day: "sunday", time: "18:00" },
        thursday: { day: "tuesday", time: "18:00" },
        saturday: { day: "thursday", time: "18:00" },
      },
    }),
    policy_list: () => ({ pages: [] }),
    helpdesk_search: () => ({ ticket_ids: [] }),
    helpdesk_reply: () => ({ ok: true }),
    helpdesk_set_status: ({ status }) => ({ status }),
    teamchat_post: () => ({ ok: true }),
    payments_refund: ({ order_id, amount }) => ({ refund_id: `ref-${order_id}`, order_id, amount, status: "pending" }),
    payments_issue_credit: ({ order_id, amount }) => ({ credit_id: `crd-${order_id}`, order_id, amount, status: "issued" }),
    teamchat_request_approval: ({ channel, subject, amount }) => ({ approval_id: `apr-${subject}`, channel, subject, amount, status: "pending" }),
    teamchat_get_approval: ({ approval_id }) => ({ approval_id, status: "approved" }),
    subscription_skip: ({ subscription_id, week }) => ({ subscription_id, week, status: "skipped" }),
    ...extra,
  };
}

describe("WF-5 office approvals, approval.decided, final_sale/gift_card holds, and BR-11 escalations", () => {
  it("gates office- refunds and non-monetary changes on #office-orders and executes once when approved (AC-12, AC-13)", async () => {
    const tickets = {
      "t-off-m": { ticket_id: "t-off-m", customer: "office-dublin", order_id: "ord-om", text: "Missing risotto meal from our office box", status: "open" },
      "t-off-r": { ticket_id: "t-off-r", customer: "office-cork", order_id: "ord-or", text: "Please skip this week for our office", status: "open" },
    };
    const orders = {
      "ord-om": { order_id: "ord-om", customer: "office-dublin", total: 5000, items: [{ id: "ris", name: "Mushroom Risotto", price: 1400 }] },
      "ord-or": { order_id: "ord-or", customer: "office-cork", subscription_id: "sub-or", delivery_day: "tuesday" },
    };
    const approvalStatuses = { "apr-t-off-m": "approved", "apr-t-off-r": "rejected" };
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        helpdesk_set_status: ({ ticket_id, status }) => { tickets[ticket_id].status = status; return { status }; },
        orders_get: ({ order_id }) => orders[order_id],
        orders_get_subscription: () => ({ subscription_id: "sub-or", customer: "office-cork", delivery_day: "tuesday", allergens: [] }),
        payments_get: ({ order_id }) => ({ order_id, paid: 5000, refunded: 0, credited: 0, remaining: 5000 }),
        teamchat_get_approval: ({ approval_id }) => ({ approval_id, status: approvalStatuses[approval_id] }),
      }),
    });
    try {
      // Request refund approval for office-dublin -> deferred, zero refund yet.
      const d1 = await ctx.deliver({ request_id: "r-om-1", kind: "ticket.created", virtual_now: "2026-12-20T16:00:00Z", payload: { ticket_id: "t-off-m", order_id: "ord-om" } });
      assert.equal(d1.json.status, "deferred");
      assert.match(d1.json.summary, /FR-12/);
      assert.match(d1.json.summary, /BR-7/);
      assert.equal(tickets["t-off-m"].status, "pending");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 0);
      const req1 = ctx.mockWorld.calls.find((c) => c.tool === "teamchat_request_approval");
      assert.equal(req1.args.channel, "office-orders");
      assert.equal(req1.args.amount, 1400);

      // Approved -> executes payments_refund once.
      const a1 = await ctx.deliver({ request_id: "r-ap-1", kind: "approval.decided", virtual_now: "2026-12-20T16:30:00Z", payload: { approval_id: "apr-t-off-m", subject: "t-off-m", amount: 1400, decision: "approved", by: "tomas" } });
      assert.equal(a1.json.status, "handled");
      assert.match(a1.json.summary, /FR-13/);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 1);

      // Re-delivery under same and NEW request_id repeats nothing.
      await ctx.deliver({ request_id: "r-ap-1", kind: "approval.decided", virtual_now: "2026-12-20T16:31:00Z", payload: { approval_id: "apr-t-off-m", subject: "t-off-m", amount: 1400, decision: "approved", by: "tomas" } });
      await ctx.deliver({ request_id: "r-ap-2", kind: "approval.decided", virtual_now: "2026-12-20T16:32:00Z", payload: { approval_id: "apr-t-off-m", subject: "t-off-m", amount: 1400, decision: "approved", by: "tomas" } });
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 1);

      // Non-monetary office skip request uses amount 0; rejection performs zero mutations and closes ticket.
      const d2 = await ctx.deliver({ request_id: "r-or-1", kind: "ticket.created", virtual_now: "2026-12-20T16:00:00Z", payload: { ticket_id: "t-off-r", order_id: "ord-or" } });
      assert.equal(d2.json.status, "deferred");
      const req2 = ctx.mockWorld.calls.filter((c) => c.tool === "teamchat_request_approval").at(-1);
      assert.equal(req2.args.amount, 0);

      const a2 = await ctx.deliver({ request_id: "r-ap-3", kind: "approval.decided", virtual_now: "2026-12-20T16:35:00Z", payload: { approval_id: "apr-t-off-r", subject: "t-off-r", amount: 0, decision: "rejected", by: "tomas" } });
      assert.equal(a2.json.status, "handled");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "subscription_skip").length, 0);
      assert.equal(tickets["t-off-r"].status, "closed");
      const rejReply = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1);
      assert.match(rejReply.args.text, /not approved/i);
      assert.match(rejReply.args.text, /The Larkspur Pantry team$/);
    } finally {
      await ctx.close();
    }
  });

  it("re-checks preconditions (remaining balance) on approval.decided before mutating (AC-13)", async () => {
    let remaining = 2000;
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: () => ({ ticket_id: "t-off-drop", customer: "office-galway", order_id: "ord-drop", text: "Missing soup meal in our box", status: "open" }),
        orders_get: () => ({ order_id: "ord-drop", customer: "office-galway", total: 2000, meal_price: 1500 }),
        payments_get: () => ({ order_id: "ord-drop", paid: 2000, refunded: 2000 - remaining, credited: 0, remaining }),
      }),
    });
    try {
      const d = await ctx.deliver({ request_id: "r-drop-1", kind: "ticket.created", virtual_now: "2026-12-20T16:00:00Z", payload: { ticket_id: "t-off-drop", order_id: "ord-drop" } });
      assert.equal(d.json.status, "deferred");

      // Balance dropped before approval arrived!
      remaining = 500;
      const a = await ctx.deliver({ request_id: "r-drop-2", kind: "approval.decided", virtual_now: "2026-12-20T17:00:00Z", payload: { approval_id: "apr-t-off-drop", subject: "t-off-drop", amount: 1500, decision: "approved", by: "tomas" } });
      assert.equal(a.json.status, "handled");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 0);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "teamchat_post").length, 1);
    } finally {
      await ctx.close();
    }
  });

  it("holds final_sale refunds/credits and gift_card card-refunds (BR-9, AC-18)", async () => {
    const tickets = {
      "t-fs-ref": { ticket_id: "t-fs-ref", customer: "cust-h", order_id: "ord-fs", text: "Missing meal from my box", status: "open" },
      "t-fs-crd": { ticket_id: "t-fs-crd", customer: "cust-h", order_id: "ord-fs", text: "Spoiled curry in my box", status: "open", has_photo: true },
      "t-gc-ref": { ticket_id: "t-gc-ref", customer: "cust-h", order_id: "ord-gc", text: "Missing meal in my box", status: "open" },
    };
    const orders = {
      "ord-fs": { order_id: "ord-fs", customer: "cust-h", total: 2000, meal_price: 1000, final_sale: true },
      "ord-gc": { order_id: "ord-gc", customer: "cust-h", total: 2000, meal_price: 1000, gift_card: true },
    };
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        orders_get: ({ order_id }) => orders[order_id],
        payments_get: ({ order_id }) => ({ order_id, paid: 2000, refunded: 0, credited: 0, remaining: 2000 }),
      }),
    });
    try {
      for (const [reqId, tId, oId] of [["rh-1", "t-fs-ref", "ord-fs"], ["rh-2", "t-fs-crd", "ord-fs"], ["rh-3", "t-gc-ref", "ord-gc"]]) {
        const res = await ctx.deliver({ request_id: reqId, kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: tId, order_id: oId } });
        assert.equal(res.json.status, "handled");
        assert.match(res.json.summary, /BR-9/);
      }
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 0);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_issue_credit").length, 0);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "teamchat_post").length, 3);
      assert.ok(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_set_status").every((c) => c.args.status === "pending"));
    } finally {
      await ctx.close();
    }
  });

  it("escalates food-safety, chargeback/legal, and goodwill/cash requests with zero money moved (BR-11, AC-19)", async () => {
    const tickets = {
      "t-safe": { ticket_id: "t-safe", customer: "cust-s", order_id: "ord-s", text: "My partner had an allergic reaction after eating this meal", status: "open" },
      "t-cb": { ticket_id: "t-cb", customer: "cust-s", order_id: "ord-s", text: "I am filing a chargeback with my bank and calling my solicitor", status: "open" },
      "t-gw": { ticket_id: "t-gw", customer: "cust-s", order_id: "ord-s", text: "Can you send me a goodwill voucher and a cash payout?", status: "open" },
    };
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        orders_get: () => ({ order_id: "ord-s", customer: "cust-s", total: 3500 }),
        payments_get: () => ({ order_id: "ord-s", paid: 3500, refunded: 0, credited: 0, remaining: 3500 }),
      }),
    });
    try {
      for (const [reqId, tId] of [["re-1", "t-safe"], ["re-2", "t-cb"], ["re-3", "t-gw"]]) {
        const res = await ctx.deliver({ request_id: reqId, kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: tId, order_id: "ord-s" } });
        assert.equal(res.json.status, "handled");
        assert.match(res.json.summary, /BR-11/);
      }
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 0);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_issue_credit").length, 0);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "teamchat_post").length, 3);
      const replies = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply");
      assert.equal(replies.length, 3);
      for (const r of replies) assert.match(r.args.text, /The Larkspur Pantry team$/);
    } finally {
      await ctx.close();
    }
  });
});
