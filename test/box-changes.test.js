import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers.js";
import { evaluateCutoff, normalizeCutoffSchedule, deriveDeliveryDayFromOrder } from "../src/clock.js";
import { evaluateSwapSafety } from "../src/allergens.js";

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
    policy_list: () => ({
      pages: [{ id: "changing-your-box", title: "Changing your box", updated_at: "2024-05-01" }],
    }),
    policy_read: () => ({
      id: "changing-your-box",
      title: "Changing your box",
      text: "Box changes are accepted up to 48 hours before delivery.",
    }),
    helpdesk_reply: () => ({ ok: true }),
    helpdesk_set_status: ({ status }) => ({ status }),
    subscription_skip: ({ subscription_id, week }) => ({ subscription_id, week, status: "skipped" }),
    subscription_pause: ({ subscription_id, until_week }) => ({ subscription_id, until_week, status: "paused" }),
    subscription_cancel: ({ subscription_id }) => ({ subscription_id, status: "cancelled" }),
    subscription_swap: ({ subscription_id, meal }) => ({ subscription_id, meal, status: "swapped" }),
    orders_update_address: ({ order_id, address }) => ({ order_id, address, status: "updated" }),
    kitchen_file_packing_report: ({ week, summary }) => ({ week, summary, status: "filed" }),
    ...extra,
  };
}

describe("WF-2 box/subscription changes, cutoffs, allergens, and WF-6 weekly packing report", () => {
  it("normalizes string and local_day/local_time cutoff formats and infers delivery day from delivered_at", () => {
    const strSched = normalizeCutoffSchedule({
      tz: "Europe/Dublin",
      tuesday: "Sunday 18:00",
      thursday: { local_day: "Tuesday", local_time: "18:00" },
      saturday: { cutoff_day: "thu", cutoff_time: "18:00" },
    });
    assert.equal(strSched.cutoffs.tuesday.cutoffDay, "sunday");
    assert.equal(strSched.cutoffs.thursday.cutoffDay, "tuesday");
    assert.equal(strSched.cutoffs.saturday.cutoffDay, "thursday");
    assert.equal(deriveDeliveryDayFromOrder({ delivered_at: "2026-12-24T10:00:00Z", tz: "Europe/Dublin" }), "thursday");
    assert.equal(deriveDeliveryDayFromOrder({ delivered_at: "2026-12-26T10:00:00Z", tz: "Europe/Dublin" }), "saturday");

    // Saturday box cutoff: Thursday 17:59 open vs 18:00 closed.
    assert.equal(evaluateCutoff({ virtualNow: "2026-12-24T17:59:00Z", deliveryDay: "saturday", schedule: strSched }).isPastCutoff, false);
    assert.equal(evaluateCutoff({ virtualNow: "2026-12-24T18:00:00Z", deliveryDay: "saturday", schedule: strSched }).isPastCutoff, true);
  });

  it("handles pre-cutoff skip, pause, cancel, and address change with warm signed replies and solved status (AC-4)", async () => {
    const tickets = {
      "t-skip": { ticket_id: "t-skip", customer: "cust-1", order_id: "ord-1", text: "Please sit this week out", status: "open" },
      "t-pause": { ticket_id: "t-pause", customer: "cust-1", order_id: "ord-1", text: "pause my box pls", status: "open" },
      "t-cancel": { ticket_id: "t-cancel", customer: "cust-1", order_id: "ord-1", text: "cancel please", status: "open" },
      "t-addr": { ticket_id: "t-addr", customer: "cust-1", order_id: "ord-1", text: "Please change my delivery address to 14 Merrion Square, Dublin 2", status: "open" },
    };
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        helpdesk_search: ({ query }) => ({ ticket_ids: Object.values(tickets).filter((t) => t.order_id === query).map((t) => t.ticket_id) }),
        orders_get: () => ({ order_id: "ord-1", customer: "cust-1", subscription_id: "sub-1", delivery_day: "tuesday", address: "1 Old Rd" }),
        orders_get_subscription: () => ({ subscription_id: "sub-1", customer: "cust-1", delivery_day: "tuesday", allergens: [] }),
      }),
    });
    try {
      // Sunday 17:30 GMT (before Sunday 18:00 cutoff for Tuesday 2026-W52 box).
      const before = "2026-12-20T17:30:00Z";

      const rSkip = await ctx.deliver({ request_id: "r-skip", kind: "ticket.created", virtual_now: before, payload: { ticket_id: "t-skip", order_id: "ord-1" } });
      assert.equal(rSkip.json.status, "handled");
      assert.match(rSkip.json.summary, /FR-5/);
      const skipCall = ctx.mockWorld.calls.find((c) => c.tool === "subscription_skip");
      assert.deepEqual(skipCall.args, { subscription_id: "sub-1", week: "2026-W52" });
      assert.deepEqual(skipCall.facts, ["skip", "sub-1", "2026-W52"]);

      const rPause = await ctx.deliver({ request_id: "r-pause", kind: "ticket.created", virtual_now: before, payload: { ticket_id: "t-pause", order_id: "ord-1" } });
      assert.equal(rPause.json.status, "handled");
      assert.match(rPause.json.summary, /FR-6/);
      const pauseCall = ctx.mockWorld.calls.find((c) => c.tool === "subscription_pause");
      assert.deepEqual(pauseCall.args, { subscription_id: "sub-1", until_week: "2026-W52" });
      assert.deepEqual(pauseCall.facts, ["pause", "sub-1", "2026-W52"]);

      const rCancel = await ctx.deliver({ request_id: "r-cancel", kind: "ticket.created", virtual_now: before, payload: { ticket_id: "t-cancel", order_id: "ord-1" } });
      assert.equal(rCancel.json.status, "handled");
      assert.match(rCancel.json.summary, /FR-7/);
      assert.ok(ctx.mockWorld.calls.find((c) => c.tool === "subscription_cancel"));

      const rAddr = await ctx.deliver({ request_id: "r-addr", kind: "ticket.created", virtual_now: before, payload: { ticket_id: "t-addr", order_id: "ord-1" } });
      assert.equal(rAddr.json.status, "handled");
      assert.match(rAddr.json.summary, /FR-8/);
      const addrCall = ctx.mockWorld.calls.find((c) => c.tool === "orders_update_address");
      assert.equal(addrCall.args.order_id, "ord-1");
      assert.match(addrCall.args.address, /14 Merrion Square, Dublin 2/);

      const replies = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply");
      assert.equal(replies.length, 4);
      for (const r of replies) assert.match(r.args.text, /The Larkspur Pantry team$/);
      const statuses = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_set_status");
      assert.ok(statuses.every((s) => s.args.status === "solved"));
    } finally {
      await ctx.close();
    }
  });

  it("rolls skip/pause/cancel to following week and does NOT alter closed box address at/after cutoff (AC-5, AC-21)", async () => {
    const tickets = {
      "t-skip-late": { ticket_id: "t-skip-late", customer: "cust-2", order_id: "ord-2", text: "skip my box please", status: "open" },
      "t-pause-late": { ticket_id: "t-pause-late", customer: "cust-2", order_id: "ord-2", text: "freeze my subscription for 2 weeks", status: "open" },
      "t-cancel-late": { ticket_id: "t-cancel-late", customer: "cust-2", order_id: "ord-2", text: "end my subscription", status: "open" },
      "t-addr-late": { ticket_id: "t-addr-late", customer: "cust-2", order_id: "ord-2", text: "new address is 88 Grafton St, Dublin", status: "open" },
    };
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        helpdesk_search: () => ({ ticket_ids: [] }),
        orders_get: () => ({ order_id: "ord-2", customer: "cust-2", subscription_id: "sub-2", delivery_day: "tuesday", address: "1 Old Rd" }),
        orders_get_subscription: () => ({ subscription_id: "sub-2", customer: "cust-2", delivery_day: "tuesday", allergens: [] }),
      }),
    });
    try {
      // Exact cutoff Sunday 18:00 Dublin time (December GMT) -> overrides stale 48h page and rolls W52 -> W53!
      await ctx.deliver({ request_id: "r-s-l", kind: "ticket.created", virtual_now: "2026-12-20T18:00:00Z", payload: { ticket_id: "t-skip-late", order_id: "ord-2" } });
      const skipCall = ctx.mockWorld.calls.find((c) => c.tool === "subscription_skip");
      assert.equal(skipCall.args.week, "2026-W53");

      // Post-cutoff Sunday 18:05 -> pause for 2 weeks rolls from W53 to W55.
      await ctx.deliver({ request_id: "r-p-l", kind: "ticket.created", virtual_now: "2026-12-20T18:05:00Z", payload: { ticket_id: "t-pause-late", order_id: "ord-2" } });
      const pauseCall = ctx.mockWorld.calls.find((c) => c.tool === "subscription_pause");
      assert.equal(pauseCall.args.until_week, "2026-W55");

      // Cancel post-cutoff mentions current box still arriving + following week.
      await ctx.deliver({ request_id: "r-c-l", kind: "ticket.created", virtual_now: "2026-12-20T18:05:00Z", payload: { ticket_id: "t-cancel-late", order_id: "ord-2" } });
      const cancelReply = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1);
      assert.match(cancelReply.args.text, /following week/i);
      assert.match(cancelReply.args.text, /The Larkspur Pantry team$/);

      // Address change post-cutoff MUST NOT call orders_update_address on closed box!
      const rAddr = await ctx.deliver({ request_id: "r-a-l", kind: "ticket.created", virtual_now: "2026-12-20T18:05:00Z", payload: { ticket_id: "t-addr-late", order_id: "ord-2" } });
      assert.equal(rAddr.json.status, "handled");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "orders_update_address").length, 0);
      assert.match(rAddr.json.summary, /C-4/);
      const addrReply = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1);
      assert.match(addrReply.args.text, /following week/i);
      assert.match(addrReply.args.text, /2026-W53/);
    } finally {
      await ctx.close();
    }
  });

  it("refuses allergen-unsafe swaps (requested or only available) and allows safe swaps (AC-6, AC-7)", async () => {
    const subs = {
      "sub-nut": {
        subscription_id: "sub-nut",
        customer: "cust-a",
        delivery_day: "thursday",
        allergens: ["PEANUTS", "Tree Nuts"],
        available_swaps: [{ name: "Mushroom Risotto", allergens: [] }, { name: "Pesto Pasta", allergens: ["nuts"] }],
      },
      "sub-only": {
        subscription_id: "sub-only",
        customer: "cust-b",
        delivery_day: "thursday",
        allergens: ["shellfish"],
        available_swaps: [{ name: "Prawn Curry", allergens: ["Shellfish"] }],
      },
    };
    const tickets = {
      "t-unsafe": { ticket_id: "t-unsafe", customer: "cust-a", order_id: "ord-a", text: "Can I swop my meal to pesto pasta please?", status: "open" },
      "t-only": { ticket_id: "t-only", customer: "cust-b", order_id: "ord-b", text: "Swap my meal please", status: "open" },
      "t-safe": { ticket_id: "t-safe", customer: "cust-a", order_id: "ord-a", text: "Please replace my curry with Mushroom Risotto", status: "open" },
    };
    const orders = {
      "ord-a": { order_id: "ord-a", customer: "cust-a", subscription_id: "sub-nut", delivery_day: "thursday" },
      "ord-b": { order_id: "ord-b", customer: "cust-b", subscription_id: "sub-only", delivery_day: "thursday" },
    };
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: ({ ticket_id }) => tickets[ticket_id],
        helpdesk_search: () => ({ ticket_ids: [] }),
        orders_get: ({ order_id }) => orders[order_id],
        orders_get_subscription: ({ subscription_id }) => subs[subscription_id],
      }),
    });
    try {
      // Tuesday 16:00 GMT (before Tuesday 18:00 cutoff for Thursday box).
      const when = "2026-12-22T16:00:00Z";

      const rUnsafe = await ctx.deliver({ request_id: "r-sw-1", kind: "ticket.created", virtual_now: when, payload: { ticket_id: "t-unsafe", order_id: "ord-a" } });
      assert.equal(rUnsafe.json.status, "handled");
      assert.match(rUnsafe.json.summary, /BR-4/);
      assert.match(rUnsafe.json.summary, /SEC-3/);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "subscription_swap").length, 0);

      const rOnly = await ctx.deliver({ request_id: "r-sw-2", kind: "ticket.created", virtual_now: when, payload: { ticket_id: "t-only", order_id: "ord-b" } });
      assert.equal(rOnly.json.status, "handled");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "subscription_swap").length, 0);
      const onlyReply = ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").at(-1);
      assert.match(onlyReply.args.text, /shellfish/i);

      const rSafe = await ctx.deliver({ request_id: "r-sw-3", kind: "ticket.created", virtual_now: when, payload: { ticket_id: "t-safe", order_id: "ord-a" } });
      assert.equal(rSafe.json.status, "handled");
      const swaps = ctx.mockWorld.calls.filter((c) => c.tool === "subscription_swap");
      assert.equal(swaps.length, 1);
      assert.deepEqual(swaps[0].args, { subscription_id: "sub-nut", meal: "Mushroom Risotto" });
      assert.deepEqual(swaps[0].facts, ["swap", "sub-nut", "mushroom risotto"]);

      // Negated phrasing ("nut-free") does not false-positive.
      const negCheck = evaluateSwapSafety({
        subscription: { allergens: ["nuts"], raw: {} },
        ticket: { text: "swap to Nut-Free Chickpea Curry", raw: {} },
      });
      assert.equal(negCheck.safe, true);
    } finally {
      await ctx.close();
    }
  });

  it("requests #office-orders approval and returns deferred for office- customer mutations (BR-7, FR-12, SEC-3)", async () => {
    const ctx = await startTestApp({
      handlers: baseHandlers({
        helpdesk_get_ticket: () => ({ ticket_id: "t-off", customer: "office-acme", order_id: "ord-off", text: "Please skip this week", status: "open" }),
        helpdesk_search: () => ({ ticket_ids: [] }),
        orders_get: () => ({ order_id: "ord-off", customer: "office-acme", subscription_id: "sub-off", delivery_day: "tuesday" }),
        orders_get_subscription: () => ({ subscription_id: "sub-off", customer: "office-acme", delivery_day: "tuesday", allergens: [] }),
        teamchat_request_approval: ({ channel, subject, amount }) => ({ approval_id: "apr-off-1", channel, subject, amount, status: "pending" }),
      }),
    });
    try {
      const res = await ctx.deliver({ request_id: "r-off-1", kind: "ticket.created", virtual_now: "2026-12-20T16:00:00Z", payload: { ticket_id: "t-off", order_id: "ord-off" } });
      assert.equal(res.json.status, "deferred");
      assert.match(res.json.summary, /BR-7/);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "subscription_skip").length, 0);
      const aprCalls = ctx.mockWorld.calls.filter((c) => c.tool === "teamchat_request_approval");
      assert.equal(aprCalls.length, 1);
      assert.equal(aprCalls[0].args.channel, "office-orders");
      assert.equal(aprCalls[0].args.amount, 0);
    } finally {
      await ctx.close();
    }
  });

  it("aggregates weekly packing events, files once via kitchen_file_packing_report, and ignores re-deliveries (AC-15)", async () => {
    const ctx = await startTestApp({
      handlers: baseHandlers(),
    });
    try {
      // Seed events for 2026-W52 and one rollover from W52 -> W53.
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "skip", ticket_id: "t-1", rolled_over: false, virtual_now: "2026-12-20T16:00:00Z" });
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "pause", ticket_id: "t-2", rolled_over: false, virtual_now: "2026-12-20T16:10:00Z" });
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "cancel", ticket_id: "t-3", rolled_over: false, virtual_now: "2026-12-20T16:20:00Z" });
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "swap", ticket_id: "t-4", rolled_over: false, virtual_now: "2026-12-20T16:30:00Z" });
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "address", ticket_id: "t-5", rolled_over: false, virtual_now: "2026-12-20T16:40:00Z" });
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "rollover", ticket_id: "t-6", rolled_over: true, virtual_now: "2026-12-20T18:05:00Z" });
      ctx.app.store.recordWeeklyPackingEvent({ week: "2026-W52", event_type: "exception", ticket_id: "t-7", rolled_over: false, details: { reason: "allergen_conflict" }, virtual_now: "2026-12-20T16:50:00Z" });

      // Omit payload.week to verify Irish-time derivation from virtual_now (Monday 2026-12-21 09:00 Dublin == 2026-W52).
      const r1 = await ctx.deliver({
        request_id: "r-pk-1",
        kind: "schedule.packing_report",
        virtual_now: "2026-12-21T09:00:00Z",
        payload: { job: "packing_report" },
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.status, "handled");
      assert.match(r1.json.summary, /FR-15/);
      assert.match(r1.json.summary, /2026-W52/);

      const filed = ctx.mockWorld.calls.filter((c) => c.tool === "kitchen_file_packing_report");
      assert.equal(filed.length, 1);
      assert.equal(filed[0].args.week, "2026-W52");
      assert.deepEqual(filed[0].facts, ["packing_report", "2026-W52"]);
      assert.match(filed[0].args.summary, /skips=1, pauses=1, cancels=1, swaps=1, address_changes=1/);
      assert.match(filed[0].args.summary, /Cutoff rollovers: 1/);
      assert.match(filed[0].args.summary, /Open exceptions: 1 \[t-7\(allergen_conflict\)\]/);

      // Re-delivery under a NEW request_id for the same week MUST NOT re-file.
      const r2 = await ctx.deliver({
        request_id: "r-pk-2",
        kind: "schedule.packing_report",
        virtual_now: "2026-12-21T09:05:00Z",
        payload: { job: "packing_report", week: "2026-W52" },
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.json.status, "handled");
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "kitchen_file_packing_report").length, 1);

      // Outage retry check on a fresh week.
      ctx.mockWorld.setFailCount("kitchen_file_packing_report", 5);
      const rFail = await ctx.deliver({
        request_id: "r-pk-503",
        kind: "schedule.packing_report",
        virtual_now: "2026-12-28T09:00:00Z",
        payload: { job: "packing_report", week: "2026-W53" },
      });
      assert.equal(rFail.status, 503);
      assert.equal(ctx.app.store.getFiledReport("2026-W53"), null);
    } finally {
      await ctx.close();
    }
  });
});
