import { DEFAULT_TIMEZONE, ESCALATION_CHANNEL } from "./config.js";
import { getLocalParts } from "./clock.js";
import { postTeamEscalation, sendCustomerReply, setTicketStatus } from "./comms.js";
import { redactSecrets, truncateText } from "./redact.js";

function uniqueRules(rules) {
  return [...new Set(rules)];
}

function buildEscalationReply(reasons) {
  if (reasons.includes("food_safety")) {
    return "We are really sorry to hear you experienced this. We have escalated your message immediately as a priority to our team for urgent review, and we will be in touch directly. If anyone is unwell, please seek medical advice right away.";
  }
  if (reasons.includes("chargeback_or_legal")) {
    return "Thank you for contacting us. We have escalated your message to our accounts and senior care team so they can review this with you directly.";
  }
  return "Thank you for getting in touch. We are unable to issue goodwill vouchers or cash payouts automatically, so we have passed your request along to our team for review.";
}

/**
 * BR-11 / FR-16 / AC-19: Escalate food-safety/allergic-reaction reports,
 * chargeback/legal threats, and unsolicited goodwill-voucher or cash-payout requests
 * with zero money moved and a short warm acknowledgment.
 */
export async function handleSafetyOrComplianceEscalation({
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
}) {
  const reasons = intent.escalationReasons?.length ? intent.escalationReasons : ["escalation"];
  const reasonLabel = reasons.join(", ");
  const appliedRules = ["FR-1", "FR-3", "WF-1", "FR-16", "BR-8", "BR-10", "BR-11"];
  if (reasons.includes("goodwill_or_cash") || intent.injection?.detected) {
    appliedRules.push("SEC-3");
  }
  if (intent.injection?.detected) {
    appliedRules.push("SEC-1", "SEC-2");
  }
  const rules = uniqueRules(appliedRules);
  const snippet = redactSecrets(ticket.text || "").slice(0, 200);

  await postTeamEscalation(
    world,
    ESCALATION_CHANNEL,
    `Escalation required (${reasonLabel}) on ticket ${ticket.id} (order ${order?.id || ticket.order_id || "none"}, customer ${ticket.customer || "unknown"}). Zero money moved and no voucher issued. Snippet: ${snippet} (${rules.join(", ")})`,
    { factKey: `escalate:${ticket.id}:${reasons.join("_")}` }
  );

  await sendCustomerReply(world, ticket, buildEscalationReply(reasons), {
    factKey: `escalate_ack:${reasons.join("_")}`,
  });

  await setTicketStatus(world, ticket, "pending", { factKey: `escalate_pending:${reasons.join("_")}` });

  const summary = truncateText(
    `Escalated ticket ${ticket.id} (${reasonLabel}) to team chat with zero money moved and no voucher issued; sent warm acknowledgment and set pending (${rules.join(", ")}).`
  );

  store.upsertTicketRecord({
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    customer_id: ticket.customer || null,
    intent: `escalation:${reasons.join("+")}`,
    status: "pending",
    photo_status: ticket.has_photo ? "present" : "missing",
    reply_sent: true,
    cutoff: cutoffEval,
    rules,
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
    details: { intent: "escalation", reasons, order_id: order?.id || null, money_moved: 0 },
  });
  store.recordWeeklyPackingEvent({
    week: cutoffEval?.effectiveWeek || getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek,
    event_type: "exception",
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    subscription_id: subscription?.id || null,
    rolled_over: false,
    details: { intent: "escalation", reasons },
    virtual_now: virtualNow,
  });
  store.logAudit({
    request_id: requestId,
    ticket_id: ticket.id,
    order_id: order?.id || null,
    event: "escalation.teamchat_posted",
    outcome: "pending",
    virtual_now: virtualNow,
    details: { reasons, rules, money_moved: 0 },
  });

  return { status: "handled", summary };
}
