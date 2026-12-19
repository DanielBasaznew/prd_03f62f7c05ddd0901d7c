import { DEFAULT_TIMEZONE, ESCALATION_CHANNEL } from "./config.js";
import { getLocalParts, parseVirtualNow } from "./clock.js";
import { postTeamEscalation, sendCustomerReply, setTicketStatus } from "./comms.js";
import { runTicketIntake } from "./intake.js";
import { handleBoxChange } from "./box-changes.js";
import { isOfficeCustomer } from "./box-parse.js";
import { handleSafetyOrComplianceEscalation } from "./escalations.js";
import { executeMissingItemRefund } from "./refunds.js";
import { executeSpoiledItemCredit, handleRefundSettledEvent } from "./settlements.js";
import { handleApprovalDecidedEvent, requestOfficeApproval } from "./approvals.js";
import { handleWeeklyPackingReport } from "./packing-report.js";
import { redactSecrets, truncateText } from "./redact.js";

const BOX_CHANGE_INTENTS = new Set(["skip", "pause", "cancel", "address", "swap"]);
const OFFICE_GATED_INTENTS = new Set(["skip", "pause", "cancel", "address", "swap", "missing", "spoiled"]);

function summarizeRules(rules) {
  return [...new Set(rules)].join(", ");
}

async function handleTicketCreated(ctx) {
  const intake = await runTicketIntake(ctx);
  if (intake.done) {
    return { status: intake.status, summary: intake.summary };
  }

  const { store, world, requestId, virtualNow } = ctx;
  const { eventKey, ticket, order, subscription, payment, intent, cutoffEval, policyRef } = intake;
  const appliedRules = ["FR-1", "FR-3", "WF-1"];
  if (cutoffEval) appliedRules.push("FR-17", "NFR-3");
  if (policyRef?.supersededByConfirmedRules) appliedRules.push("C-4", "BR-1", "BR-2");
  if (intent.injection.detected) appliedRules.push("SEC-1", "SEC-2", "SEC-3");

  // BR-11 / AC-19: Food-safety, chargeback/legal, and goodwill/cash escalations move zero money.
  if (intent.primary === "escalation") {
    return handleSafetyOrComplianceEscalation({
      world, store, requestId, virtualNow, eventKey, ticket, order, subscription, intent, cutoffEval,
    });
  }

  // WF-5 / BR-7 / FR-12: Gate all office- account changes, refunds, and credits on #office-orders approval.
  const customerId = ticket.customer || order?.customer || subscription?.customer || "";
  if (OFFICE_GATED_INTENTS.has(intent.primary) && isOfficeCustomer(customerId)) {
    return requestOfficeApproval({
      world, store, requestId, virtualNow, eventKey, ticket, order, subscription, intent, cutoffEval,
    });
  }

  // WF-3: Missing-item card refund.
  if (intent.primary === "missing") {
    return executeMissingItemRefund({
      world, store, requestId, virtualNow, eventKey, ticket, order, subscription, payment,
      extraRules: intent.injection.detected ? ["SEC-1", "SEC-2", "SEC-3"] : [],
    });
  }

  // WF-4: Spoiled-item photo-verified store credit (never cash).
  if (intent.primary === "spoiled") {
    return executeSpoiledItemCredit({
      world, store, requestId, virtualNow, eventKey, ticket, order, subscription, payment,
      extraRules: intent.injection.detected ? ["SEC-1", "SEC-2", "SEC-3"] : [],
    });
  }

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

async function handleApprovalDecided(ctx) {
  return handleApprovalDecidedEvent(ctx);
}

async function handleRefundSettled(ctx) {
  return handleRefundSettledEvent(ctx);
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
