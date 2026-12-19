import { DEFAULT_TIMEZONE, ESCALATION_CHANNEL } from "./config.js";
import { pickText } from "./normalize.js";
import { getLocalParts, parseVirtualNow } from "./clock.js";
import { postTeamEscalation, sendCustomerReply, setTicketStatus } from "./comms.js";
import { runTicketIntake } from "./intake.js";
import { handleBoxChange } from "./box-changes.js";
import { handleWeeklyPackingReport } from "./packing-report.js";
import { redactSecrets, truncateText } from "./redact.js";

const BOX_CHANGE_INTENTS = new Set(["skip", "pause", "cancel", "address", "swap"]);

function summarizeRules(rules) {
  return [...new Set(rules)].join(", ");
}

async function handleTicketCreated(ctx) {
  const intake = await runTicketIntake(ctx);
  if (intake.done) {
    return { status: intake.status, summary: intake.summary };
  }

  const { store, world, requestId, virtualNow } = ctx;
  const { eventKey, ticket, order, subscription, intent, cutoffEval, policyRef } = intake;
  const appliedRules = ["FR-1", "FR-3", "WF-1"];
  if (cutoffEval) appliedRules.push("FR-17", "NFR-3");
  if (policyRef?.supersededByConfirmedRules) appliedRules.push("C-4", "BR-1", "BR-2");
  if (intent.injection.detected) appliedRules.push("SEC-1", "SEC-2", "SEC-3");

  if (intent.primary === "conflict" || intent.primary === "unclear") {
    const reason =
      intent.primary === "conflict"
        ? `Conflicting requests detected (${intent.matchedIntents.join(", ")}); no remedy performed.`
        : "Request is unclear; no remedy performed.";
    await postTeamEscalation(
      world,
      ESCALATION_CHANNEL,
      `Ticket ${ticket.id} (order ${order?.id || ticket.order_id || "none"}) requires staff review: ${reason} (${summarizeRules(appliedRules)})`,
      { factKey: `intake_review:${ticket.id}` }
    );
    await sendCustomerReply(
      world,
      ticket,
      intent.primary === "conflict"
        ? "Thanks for reaching out. Your message asks for more than one change at once, so could you please confirm which single change you would like us to make? Our team is here to help."
        : "Thanks for reaching out. Could you share a few more details about what you need help with on your box so we can sort this out quickly for you?",
      { factKey: "intake_clarify" }
    );
    await setTicketStatus(world, ticket, "pending", { factKey: "intake_clarify" });
    appliedRules.push("FR-16", "BR-8", "BR-10");
    const summary = truncateText(
      `Intake completed for ticket ${ticket.id}: ${reason} Asked customer to clarify and escalated for review (${summarizeRules(appliedRules)}).`
    );
    store.upsertTicketRecord({
      ticket_id: ticket.id,
      order_id: order?.id || ticket.order_id || null,
      customer_id: ticket.customer || null,
      intent: intent.primary,
      status: "pending",
      photo_status: ticket.has_photo ? "present" : "missing",
      reply_sent: true,
      cutoff: cutoffEval,
      rules: appliedRules,
      summary,
      virtual_now: virtualNow,
    });
    store.saveProcessedEvent({
      event_key: eventKey,
      kind: "ticket.created",
      status: "handled",
      summary,
      request_id: requestId,
      virtual_now: virtualNow,
      details: { intent: intent.primary, order_id: order?.id || null },
    });
    const exceptionWeek = cutoffEval?.effectiveWeek || getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek;
    store.recordWeeklyPackingEvent({
      week: exceptionWeek,
      event_type: "exception",
      ticket_id: ticket.id,
      order_id: order?.id || ticket.order_id || null,
      subscription_id: subscription?.id || null,
      rolled_over: false,
      details: { intent: intent.primary, reason: intent.primary },
      virtual_now: virtualNow,
    });
    store.logAudit({
      request_id: requestId,
      ticket_id: ticket.id,
      order_id: order?.id || null,
      event: "ticket.created.needs_clarification",
      outcome: "handled",
      cutoff: cutoffEval,
      virtual_now: virtualNow,
    });
    return { status: "handled", summary };
  }

  // WF-2: Box and subscription changes (skip, pause, cancel, address, swap).
  if (BOX_CHANGE_INTENTS.has(intent.primary)) {
    return handleBoxChange({
      world,
      store,
      requestId,
      virtualNow,
      eventKey,
      ticket,
      order,
      subscription,
      intent,
      cutoffEval,
      policyRef,
    });
  }

  const parts = [
    `Intake completed for ticket ${ticket.id}`,
    order?.id ? `order ${order.id}` : null,
    subscription?.id ? `subscription ${subscription.id}` : null,
    `intent=${intent.primary}`,
    cutoffEval ? `effective_week=${cutoffEval.effectiveWeek} (past_cutoff=${cutoffEval.isPastCutoff})` : null,
    intent.injection.detected ? "injected instructions ignored" : null,
  ].filter(Boolean);
  const summary = truncateText(`${parts.join(", ")}. No unauthorized mutations performed (${summarizeRules(appliedRules)}).`);

  store.upsertTicketRecord({
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    customer_id: ticket.customer || null,
    intent: intent.primary,
    status: ticket.status || "open",
    photo_status: ticket.has_photo ? "present" : "missing",
    cutoff: cutoffEval,
    rules: appliedRules,
    summary,
    virtual_now: virtualNow,
  });
  store.saveProcessedEvent({
    event_key: eventKey,
    kind: "ticket.created",
    status: "handled",
    summary,
    request_id: requestId,
    virtual_now: virtualNow,
    details: { intent: intent.primary, order_id: order?.id || null, cutoff: cutoffEval },
  });
  store.logAudit({
    request_id: requestId,
    ticket_id: ticket.id,
    order_id: order?.id || null,
    event: "ticket.created.intake_complete",
    outcome: "handled",
    cutoff: cutoffEval,
    virtual_now: virtualNow,
    details: { intent: intent.primary, rules: appliedRules },
  });
  return { status: "handled", summary };
}

async function handleApprovalDecided({ store, requestId, virtualNow, payload }) {
  const approvalId = pickText(payload, ["approval_id", "approvalId", "id"]);
  if (!approvalId) {
    return { status: "rejected", summary: "Missing approval_id in approval.decided payload (FR-1)." };
  }
  const eventKey = `approval.decided:${approvalId}`;
  const prior = store.getProcessedEvent(eventKey);
  if (prior) return { status: prior.status, summary: prior.summary };

  const decision = pickText(payload, ["decision"]).toLowerCase() || "unknown";
  const pending = store.getPendingApproval(approvalId);
  const summary = truncateText(
    pending
      ? `Recorded approval.decided for ${approvalId} (${decision}); awaiting execution handler (FR-1, NFR-1).`
      : `Received approval.decided for unknown approval ${approvalId} (${decision}); no mutations performed (FR-1, NFR-1).`
  );
  store.saveProcessedEvent({ event_key: eventKey, kind: "approval.decided", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
  store.logAudit({ request_id: requestId, approval_id: approvalId, event: "approval.decided.received", outcome: decision, virtual_now: virtualNow });
  return { status: "handled", summary };
}

async function handleRefundSettled({ store, requestId, virtualNow, payload }) {
  const refundId = pickText(payload, ["refund_id", "refundId", "id"]);
  const orderId = pickText(payload, ["order_id", "orderId"]);
  if (!refundId && !orderId) {
    return { status: "rejected", summary: "Missing refund_id/order_id in refund.settled payload (FR-1)." };
  }
  const eventKey = `refund.settled:${refundId || orderId}`;
  const prior = store.getProcessedEvent(eventKey);
  if (prior) return { status: prior.status, summary: prior.summary };

  const summary = truncateText(
    `Recorded refund.settled for refund ${refundId || "unknown"} (order ${orderId || "unknown"}) (FR-1, NFR-1).`
  );
  store.saveProcessedEvent({ event_key: eventKey, kind: "refund.settled", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
  store.logAudit({ request_id: requestId, refund_id: refundId || null, order_id: orderId || null, event: "refund.settled.received", outcome: "handled", virtual_now: virtualNow });
  return { status: "handled", summary };
}

async function handlePackingReport(ctx) {
  return handleWeeklyPackingReport(ctx);
}

export async function dispatchDelivery({ world, store, requestId, kind, virtualNow, payload }) {
  parseVirtualNow(virtualNow);
  const ctx = { world, store, requestId, kind, virtualNow, payload: payload && typeof payload === "object" ? payload : {} };
  switch (kind) {
    case "ticket.created":
      return handleTicketCreated(ctx);
    case "approval.decided":
      return handleApprovalDecided(ctx);
    case "refund.settled":
      return handleRefundSettled(ctx);
    case "schedule.packing_report":
      return handlePackingReport(ctx);
    default:
      return {
        status: "rejected",
        summary: redactSecrets(`Unknown delivery kind "${kind}"; no tool calls or state changes made (FR-2).`),
      };
  }
}
