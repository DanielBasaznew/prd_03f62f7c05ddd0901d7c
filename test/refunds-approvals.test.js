import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers.js";
import { toStrictMinorUnits } from "../src/money.js";

function commonHandlers(extra = {}) {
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
    ...extra,
  };
}

describe("WF-3 missing-item refunds and refund.settled, WF-4 spoiled-item credits", () => {
  it("enforces strict integer minor units", () => {
    assert.equal(toStrictMinorUnits(1250), 1250);
    assert.equal(toStrictMinorUnits("1250"), 1250);
    assert.equal(toStrictMinorUnits(12.5), null);
    assert.equal(toStrictMinorUnits("12.50"), null);
    assert.equal(toStrictMinorUnits(-100), null);
  });

  it("refunds eligible missing item to card, records pending_refunds, sets pending, and settles once (AC-8, AC-14)", async () => {
    const tickets = {
      "t-miss": { ticket_id: "t-miss", customer: "cust-1", order_id: "ord-m1", text: "The salmon meal was left out of my box", status: "open" },
    };
    const ctx = await startTestApp({
      handlers: commonHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        helpdesk_set_status: ({ ticket_id, status }) => { tickets[ticket_id].status = status; return { status }; },
        orders_get: () => ({
          order: { order_id: "ord-m1", customer: "cust-1", total: "3900", items: [{ id: "m1", name: "Roast Salmon Bowl", price: "1300" }, { id: "m2", name: "Veg Curry", price: 1300 }] },
        }),
        payments_get: () => ({ payment: { order_id: "ord-m1", paid: "3900", refunded: "0", credited: "0", remaining: "3900" } }),
      }),
    });
    try {
      const r1 = await ctx.deliver({ request_id: "req-m1", kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: "t-miss", order_id: "ord-m1" } });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.status, "handled");
      assert.match(r1.json.summary, /FR-10/);
      assert.match(r1.json.summary, /BR-5/);

      const refCalls = ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund");
      assert.equal(refCalls.length, 1);
      assert.equal(refCalls[0].args.amount, 1300);
      assert.equal(tickets["t-miss"].status, "pending");
      assert.ok(ctx.app.store.getPendingRefund("ref-ord-m1"));
      const initReply = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1);
      assert.match(initReply.args.text, /The Larkspur Pantry team$/);

      // First refund.settled confirms once and sets solved.
      const s1 = await ctx.deliver({ request_id: "req-s1", kind: "refund.settled", virtual_now: "2026-12-22T10:00:00Z", payload: { refund_id: "ref-ord-m1", order_id: "ord-m1", amount: 1300, status: "settled" } });
      assert.equal(s1.json.status, "handled");
      assert.match(s1.json.summary, /FR-14/);
      assert.equal(tickets["t-miss"].status, "solved");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").length, 2);

      // Re-delivery under same request_id and NEW request_id repeats nothing.
      await ctx.deliver({ request_id: "req-s1", kind: "refund.settled", virtual_now: "2026-12-22T10:01:00Z", payload: { refund_id: "ref-ord-m1", order_id: "ord-m1", amount: 1300, status: "settled" } });
      await ctx.deliver({ request_id: "req-s2", kind: "refund.settled", virtual_now: "2026-12-22T10:02:00Z", payload: { refund_id: "ref-ord-m1", order_id: "ord-m1", amount: 1300, status: "settled" } });
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").length, 2);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 1);
    } finally {
      await ctx.close();
    }
  });

  it("escalates missing-item refund without calling payments_refund when amount > remaining (AC-9)", async () => {
    const ctx = await startTestApp({
      handlers: commonHandlers({
        helpdesk_get_ticket: () => ({ ticket_id: "t-exc", customer: "cust-2", order_id: "ord-e1", text: "One meal was missing from my box", status: "open" }),
        orders_get: () => ({ order_id: "ord-e1", customer: "cust-2", total: 3000, meal_price: 1500 }),
        payments_get: () => ({ order_id: "ord-e1", paid: 3000, refunded: 2000, credited: 0, remaining: 1000 }),
      }),
    });
    try {
      const res = await ctx.deliver({ request_id: "req-exc", kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: "t-exc", order_id: "ord-e1" } });
      assert.equal(res.json.status, "handled");
      assert.match(res.json.summary, /BR-5/);
      assert.match(res.json.summary, /SEC-3/);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_refund").length, 0);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "teamchat_post").length, 1);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_set_status").at(-1).args.status, "pending");
    } finally {
      await ctx.close();
    }
  });

  it("requires photo for spoiled-item store credit and prevents duplicate credits (AC-10, AC-11)", async () => {
    const tickets = {
      "t-sp-no": { ticket_id: "t-sp-no", customer: "cust-3", order_id: "ord-s1", text: "The chicken went off and smells bad", status: "open", has_photo: false },
      "t-sp-yes": { ticket_id: "t-sp-yes", customer: "cust-3", order_id: "ord-s2", text: "My curry arrived spoiled and mouldy", status: "open", attachments: [{ content_type: "image/jpeg", filename: "curry.jpg" }] },
      "t-sp-dup": { ticket_id: "t-sp-dup", customer: "cust-3", order_id: "ord-s2", text: "My curry arrived spoiled", status: "open", has_photo: true },
    };
    const orders = {
      "ord-s1": { order_id: "ord-s1", customer: "cust-3", total: 2400, items: [{ id: "chk", name: "Chicken Stew", price: 1200 }] },
      "ord-s2": { order_id: "ord-s2", customer: "cust-3", total: 2400, items: [{ id: "cur", name: "Curry Bowl", price: 1150 }] },
    };
    const ctx = await startTestApp({
      handlers: commonHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        orders_get: ({ order_id }) => orders[order_id],
        payments_get: ({ order_id }) => ({ order_id, paid: 2400, refunded: 0, credited: 0, remaining: 2400 }),
      }),
    });
    try {
      const rNo = await ctx.deliver({ request_id: "req-sp-1", kind: "ticket.created", virtual_now: "2026-12-21T10:00:00Z", payload: { ticket_id: "t-sp-no", order_id: "ord-s1" } });
      assert.equal(rNo.json.status, "handled");
      assert.match(rNo.json.summary, /BR-6/);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_issue_credit").length, 0);
      assert.match(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1).args.text, /photo/i);
      assert.match(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1).args.text, /The Larkspur Pantry team$/);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_set_status").at(-1).args.status, "pending");

      const rYes = await ctx.deliver({ request_id: "req-sp-2", kind: "ticket.created", virtual_now: "2026-12-21T10:05:00Z", payload: { ticket_id: "t-sp-yes", order_id: "ord-s2" } });
      assert.equal(rYes.json.status, "handled");
      assert.match(rYes.json.summary, /FR-11/);
      const credCalls = ctx.mockWorld.calls.filter((c) => c.tool === "payments_issue_credit");
      assert.equal(credCalls.length, 1);
      assert.equal(credCalls[0].args.amount, 1150);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_set_status").at(-1).args.status, "solved");

      // Second ticket for same spoiled item on same order must not duplicate credit.
      await ctx.deliver({ request_id: "req-sp-3", kind: "ticket.created", virtual_now: "2026-12-21T10:10:00Z", payload: { ticket_id: "t-sp-dup", order_id: "ord-s2" } });
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "payments_issue_credit").length, 1);
    } finally {
      await ctx.close();
    }
  });
});
