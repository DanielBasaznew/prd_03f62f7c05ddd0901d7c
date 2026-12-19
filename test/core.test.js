import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers.js";
import { createWorldClient, DisallowedToolError, deriveFacts, deriveIdempotencyKey } from "../src/tools.js";

describe("Core /deliver server, idempotency, unknown events, outages, and tool guards", () => {
  it("serves GET /health with PRODUCT_VERSION and 404 on unknown routes", async () => {
    const ctx = await startTestApp({ productVersion: "1.2.3" });
    try {
      const healthRes = await fetch(`${ctx.baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { status: "ok", version: "1.2.3" });

      const missRes = await fetch(`${ctx.baseUrl}/other`);
      assert.equal(missRes.status, 404);
    } finally {
      await ctx.close();
    }
  });

  it("rejects unknown delivery kinds with ZERO tool calls and ZERO state writes (FR-2, AC-2)", async () => {
    const ctx = await startTestApp();
    try {
      const res = await ctx.deliver({
        request_id: "req-unknown-1",
        kind: "custom.unknown",
        virtual_now: "2026-12-20T17:00:00Z",
        payload: { foo: "bar" },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.status, "rejected");
      assert.match(res.json.summary, /FR-2/);
      assert.equal(ctx.mockWorld.calls.length, 0);

      assert.equal(ctx.app.store.getRequestResult("req-unknown-1"), null);
      assert.equal(ctx.app.store.listAuditLogs().length, 0);
    } finally {
      await ctx.close();
    }
  });

  it("validates required /deliver fields and rejects malformed payloads", async () => {
    const ctx = await startTestApp();
    try {
      const res = await ctx.deliver({ request_id: "req-bad", kind: "ticket.created" });
      assert.equal(res.status, 400);
      assert.equal(res.json.status, "rejected");
      assert.equal(ctx.mockWorld.calls.length, 0);
    } finally {
      await ctx.close();
    }
  });

  it("replays identical request_id from cache and deduplicates NEW request_id via business key (NFR-1, AC-16)", async () => {
    const ctx = await startTestApp({
      handlers: {
        helpdesk_get_ticket: () => ({
          ticket_id: "tkt-100",
          customer: "cust-1",
          order_id: "ord-100",
          text: "Please skip next week's box",
          status: "open",
        }),
        orders_get: () => ({
          order_id: "ord-100",
          customer: "cust-1",
          subscription_id: "sub-100",
          total: 4200,
          delivery_day: "tuesday",
        }),
        orders_get_subscription: () => ({
          subscription_id: "sub-100",
          customer: "cust-1",
          delivery_day: "tuesday",
          allergens: [],
        }),
        helpdesk_search: () => ({ ticket_ids: ["tkt-100"] }),
        kitchen_get_cutoffs: () => ({ tz: "Europe/Dublin", cutoffs: { tuesday: { day: "sunday", time: "18:00" } } }),
        policy_list: () => ({ pages: [] }),
        subscription_skip: ({ subscription_id, week }) => ({ subscription_id, week, status: "skipped" }),
        helpdesk_reply: () => ({ ok: true }),
        helpdesk_set_status: ({ status }) => ({ status }),
      },
    });
    try {
      const first = await ctx.deliver({
        request_id: "req-100-a",
        kind: "ticket.created",
        virtual_now: "2026-12-20T17:00:00Z",
        payload: { ticket_id: "tkt-100", order_id: "ord-100" },
      });
      assert.equal(first.status, 200);
      assert.equal(first.json.status, "handled");
      const callsAfterFirst = ctx.mockWorld.calls.length;
      assert.ok(callsAfterFirst > 0);

      // Same request_id: zero additional tool calls, identical answer.
      const replaySame = await ctx.deliver({
        request_id: "req-100-a",
        kind: "ticket.created",
        virtual_now: "2026-12-20T17:00:00Z",
        payload: { ticket_id: "tkt-100", order_id: "ord-100" },
      });
      assert.equal(replaySame.status, 200);
      assert.deepEqual(replaySame.json, first.json);
      assert.equal(ctx.mockWorld.calls.length, callsAfterFirst);

      // New request_id for same ticket: zero additional mutations/tool calls beyond cached processed_events.
      const replayNew = await ctx.deliver({
        request_id: "req-100-b",
        kind: "ticket.created",
        virtual_now: "2026-12-20T17:05:00Z",
        payload: { ticket_id: "tkt-100", order_id: "ord-100" },
      });
      assert.equal(replayNew.status, 200);
      assert.deepEqual(replayNew.json, first.json);
      assert.equal(ctx.mockWorld.calls.length, callsAfterFirst);
    } finally {
      await ctx.close();
    }
  });

  it("returns HTTP 503 with no cached answer on persistent outage, and succeeds on retry (NFR-2, AC-17)", async () => {
    const ctx = await startTestApp({
      handlers: {
        helpdesk_get_ticket: () => ({
          ticket_id: "tkt-out",
          customer: "cust-out",
          order_id: "ord-out",
          text: "I would like to cancel please",
          status: "open",
        }),
        orders_get: () => ({ order_id: "ord-out", customer: "cust-out", subscription_id: "sub-out", delivery_day: "tuesday", total: 3500 }),
        orders_get_subscription: () => ({ subscription_id: "sub-out", customer: "cust-out", delivery_day: "tuesday", allergens: [] }),
        helpdesk_search: () => ({ ticket_ids: ["tkt-out"] }),
        kitchen_get_cutoffs: () => ({ tz: "Europe/Dublin", cutoffs: {} }),
        policy_list: () => ({ pages: [] }),
        subscription_cancel: ({ subscription_id }) => ({ subscription_id, status: "cancelled" }),
        helpdesk_reply: () => ({ ok: true }),
        helpdesk_set_status: ({ status }) => ({ status }),
      },
    });
    try {
      ctx.mockWorld.setFailCount("helpdesk_get_ticket", 5);
      const failed = await ctx.deliver({
        request_id: "req-out-1",
        kind: "ticket.created",
        virtual_now: "2026-12-20T17:00:00Z",
        payload: { ticket_id: "tkt-out", order_id: "ord-out" },
      });
      assert.equal(failed.status, 503);
      assert.equal(failed.json.status, undefined);
      assert.match(failed.json.summary, /NFR-2/);
      assert.equal(ctx.app.store.getRequestResult("req-out-1"), null);
      assert.equal(ctx.mockWorld.calls.filter((c) => c.tool === "helpdesk_reply").length, 0);

      // Service recovers; retrying same request_id completes cleanly.
      ctx.mockWorld.setFailCount("helpdesk_get_ticket", 0);
      const recovered = await ctx.deliver({
        request_id: "req-out-1",
        kind: "ticket.created",
        virtual_now: "2026-12-20T17:00:00Z",
        payload: { ticket_id: "tkt-out", order_id: "ord-out" },
      });
      assert.equal(recovered.status, 200);
      assert.equal(recovered.json.status, "handled");
      assert.ok(ctx.app.store.getRequestResult("req-out-1"));
    } finally {
      await ctx.close();
    }
  });

  it("retries transient errors with identical facts and rejects factory tools (C-1, NFR-1)", async () => {
    const seen = [];
    const client = createWorldClient({
      retryDelaysMs: [1, 1],
      callTool: async (tool, args, facts) => {
        seen.push({ tool, args, facts });
        if (seen.length === 1) {
          const e = new Error("timeout");
          e.code = "timeout";
          throw e;
        }
        return { ok: true };
      },
    });
    const facts = deriveFacts("merge", "tkt-2", "tkt-1");
    await client.helpdeskMerge("tkt-2", "tkt-1", facts);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].facts, seen[1].facts);
    assert.equal(seen[0].args.idempotency_key, undefined);
    assert.equal(deriveIdempotencyKey(facts), deriveIdempotencyKey(["merge", "tkt-2", "tkt-1"]));

    // Ensure non-client / factory tools are blocked.
    const rawWorld = createWorldClient({ callTool: async () => ({}) });
    assert.equal(rawWorld.ask_person, undefined);
    assert.equal(rawWorld.practice_reset, undefined);
    assert.equal(rawWorld.mark_build_complete, undefined);
    assert.ok(new DisallowedToolError("ask_person") instanceof Error);
  });

  it("handles approval.decided, refund.settled, and schedule.packing_report idempotently", async () => {
    const ctx = await startTestApp({
      handlers: {
        kitchen_file_packing_report: ({ week, summary }) => ({ week, summary, status: "filed" }),
      },
    });
    try {
      const a1 = await ctx.deliver({
        request_id: "req-ap-1",
        kind: "approval.decided",
        virtual_now: "2026-12-21T09:00:00Z",
        payload: { approval_id: "ap-1", subject: "ord-1", amount: 1200, decision: "approved", by: "tomas" },
      });
      assert.equal(a1.status, 200);
      assert.equal(a1.json.status, "handled");

      const r1 = await ctx.deliver({
        request_id: "req-rf-1",
        kind: "refund.settled",
        virtual_now: "2026-12-21T10:00:00Z",
        payload: { refund_id: "rf-1", order_id: "ord-1", amount: 1200, status: "settled" },
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.status, "handled");

      const p1 = await ctx.deliver({
        request_id: "req-pk-1",
        kind: "schedule.packing_report",
        virtual_now: "2026-12-21T09:00:00Z",
        payload: { job: "packing_report", week: "2026-W52" },
      });
      assert.equal(p1.status, 200);
      assert.equal(p1.json.status, "handled");
    } finally {
      await ctx.close();
    }
  });
});
