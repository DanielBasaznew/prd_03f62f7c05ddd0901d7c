import { DEFAULT_TIMEZONE, ESCALATION_CHANNEL } from "./config.js";
import { getLocalParts } from "./clock.js";
import { normalizePayment, pickText } from "./normalize.js";
import {
  checkOrderMoneyHold,
  formatMinorUnits,
  hasPriorRefundOrCredit,
  resolveMealPriceAndItem,
  toStrictMinorUnits,
} from "./money.js";
import { postTeamEscalation, sendCustomerReply, setTicketStatus } from "./comms.js";
import { deriveFacts, deriveIdempotencyKey } from "./tools.js";
import { truncateText } from "./redact.js";

function uniqueRules(rules) {
  return [...new Set(rules)];
}

function recordException(store, { virtualNow, ticket, order, subscription, intent, reason }) {
  store.recordWeeklyPackingEvent({
    week: getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek,
    event_type: "exception",
    ticket_id: ticket?.id ?? null,
    order_id: order?.id || ticket?.order_id || null,
    subscription_id: subscription?.id || null,
    rolled_over: false,
    details: { intent, reason },
    virtual_now: virtualNow,
  });
}

function persistTicketOutcome({ store, requestId, virtualNow, eventKey, ticket, order, intent, status, summary, rules, replySent, auditEvent, details = null }) {
  store.upsertTicketRecord({
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    customer_id: ticket.customer || null,
    intent,
    status,
    photo_status: ticket.has_photo ? "present" : "missing",
    reply_sent: Boolean(replySent),
    rules,
    summary,
    virtual_now: virtualNow,
  });
  if (eventKey) {
    store.saveProcessedEvent({
      event_key: eventKey,
      kind: "ticket.created",
      status: "handled",
      summary,
      request_id: requestId,
      virtual_now: virtualNow,
      details: { intent, order_id: order?.id || null, ...(details || {}) },
    });
  }
  store.logAudit({
    request_id: requestId,
    ticket_id: ticket.id,
    order_id: order?.id || null,
    refund_id: details?.refund_id ?? null,
    event: auditEvent,
    outcome: details?.outcome || status,
    virtual_now: virtualNow,
    details: { rules, ...(details || {}) },
  });
  return { status: "handled", summary };
}

async function holdForOrderFlag({ world, store, requestId, virtualNow, eventKey, ticket, order, subscription, intent, holdReason, baseRules, fromApproval }) {
  const rules = uniqueRules([...baseRules, "BR-9", "FR-16", "BR-8", "BR-10"]);
  const actionWord = intent === "missing" ? "card refund" : "store credit";
  await postTeamEscalation(
    world,
    ESCALATION_CHANNEL,
    `Hold (${holdReason}) on ticket ${ticket.id} (order ${order.id}): automatic ${actionWord} blocked pending accounts review. (${rules.join(", ")})`,
    { factKey: `hold_${holdReason}:${ticket.id}` }
  );
  const replyText =
    holdReason === "final_sale"
      ? `Thank you for letting us know. Because order ${order.id} is marked final sale, we cannot issue an automatic ${actionWord}, so our accounts team is reviewing this for you.`
      : `Thank you for letting us know. Because order ${order.id} was paid with a gift card, we cannot issue an automatic refund to a card, so our accounts team is reviewing this for you.`;
  await sendCustomerReply(world, ticket, replyText, { factKey: `hold_${holdReason}:${intent}` });
  await setTicketStatus(world, ticket, "pending", { factKey: `hold_${holdReason}` });
  recordException(store, { virtualNow, ticket, order, subscription, intent, reason: holdReason });
  const summary = truncateText(
    `Held ${intent} ${actionWord} on ${holdReason} order ${order.id} (ticket ${ticket.id}); zero money moved and escalated for review (${rules.join(", ")}).`
  );
  return persistTicketOutcome({
    store, requestId, virtualNow, eventKey: fromApproval ? null : eventKey,
    ticket, order, intent, status: "pending", summary, rules, replySent: true,
    auditEvent: `wf.${intent}.hold_${holdReason}`,
    details: { outcome: `held_${holdReason}`, money_moved: 0 },
  });
}

/**
 * WF-3: Execute missing-item refund with full precondition guards.
 */
export async function executeMissingItemRefund({
  world, store, requestId, virtualNow, eventKey = null, ticket, order, subscription = null,
  payment = null, extraRules = [], fromApproval = false, approvedAmount = null,
}) {
  const baseRules = ["FR-1", "FR-3", "WF-1", "WF-3", "FR-10", "BR-5", "BR-12", ...extraRules];
  if (!order?.id) {
    const rules = uniqueRules([...baseRules, "FR-16", "BR-8", "BR-10"]);
    await sendCustomerReply(world, ticket, "We are sorry a meal was missing. Could you reply with your order reference so we can look up the payment and arrange your refund?", { factKey: "missing_need_order" });
    await setTicketStatus(world, ticket, "pending", { factKey: "missing_need_order" });
    return persistTicketOutcome({
      store, requestId, virtualNow, eventKey: fromApproval ? null : eventKey, ticket, order,
      intent: "missing", status: "pending", rules, replySent: true, auditEvent: "wf3.missing.no_order",
      summary: truncateText(`Held missing-item ticket ${ticket.id}: missing order record (${rules.join(", ")}).`),
      details: { outcome: "needs_order" },
    });
  }

  const hold = checkOrderMoneyHold(order, "refund");
  if (hold.held) {
    return holdForOrderFlag({ world, store, requestId, virtualNow, eventKey, ticket, order, subscription, intent: "missing", holdReason: hold.reason, baseRules, fromApproval });
  }

  const livePayment = payment && !fromApproval ? payment : normalizePayment(await world.paymentsGet(order.id), order.id);
  const priceInfo = resolveMealPriceAndItem({ order, ticket });
  const amount = fromApproval && toStrictMinorUnits(approvedAmount) > 0 ? toStrictMinorUnits(approvedAmount) : priceInfo.amount;
  const itemKey = priceInfo.itemKey;
  const itemLabel = priceInfo.itemLabel;

  const prior = hasPriorRefundOrCredit({ store, orderId: order.id, payment: livePayment, itemKey, itemLabel, ticketId: ticket.id, kind: "refund" });
  if (prior.duplicate) {
    const rules = uniqueRules([...baseRules, "FR-16", "BR-8", "BR-10", "NFR-1"]);
    await sendCustomerReply(world, ticket, `We checked your order ${order.id} and a refund for this missing item has already been recorded, so we have not issued a duplicate refund.`, { factKey: "missing_dup_refund" });
    await setTicketStatus(world, ticket, "pending", { factKey: "missing_dup_refund" });
    return persistTicketOutcome({
      store, requestId, virtualNow, eventKey: fromApproval ? null : eventKey, ticket, order,
      intent: "missing", status: "pending", rules, replySent: true, auditEvent: "wf3.missing.duplicate_prevented",
      summary: truncateText(`Skipped duplicate refund on order ${order.id} (item=${itemKey}, source=${prior.source}) (${rules.join(", ")}).`),
      details: { outcome: "duplicate_prevented", item_key: itemKey },
    });
  }

  const remaining = toStrictMinorUnits(livePayment.remaining) ?? 0;
  if (!Number.isInteger(amount) || amount <= 0 || amount > remaining) {
    const rules = uniqueRules([...baseRules, "SEC-3", "FR-16", "BR-8", "BR-10"]);
    await postTeamEscalation(
      world,
      ESCALATION_CHANNEL,
      `Missing-item refund escalated on ticket ${ticket.id} (order ${order.id}): requested ${amount ?? "unknown"} minor units vs remaining ${remaining} minor units. Did not call payments_refund to avoid exceeds_remaining. (${rules.join(", ")})`,
      { factKey: `refund_exceeds:${ticket.id}` }
    );
    await sendCustomerReply(world, ticket, `We are sorry about the missing item on order ${order.id}. Because the refund amount cannot be processed automatically against the remaining balance, our team is reviewing this for you right away.`, { factKey: "missing_exceeds_remaining" });
    await setTicketStatus(world, ticket, "pending", { factKey: "missing_exceeds_remaining" });
    recordException(store, { virtualNow, ticket, order, subscription, intent: "missing", reason: "exceeds_remaining" });
    return persistTicketOutcome({
      store, requestId, virtualNow, eventKey: fromApproval ? null : eventKey, ticket, order,
      intent: "missing", status: "pending", rules, replySent: true, auditEvent: "wf3.missing.exceeds_remaining",
      summary: truncateText(`Escalated missing-item refund on order ${order.id} (amount=${amount ?? "invalid"}, remaining=${remaining}); payments_refund not called (${rules.join(", ")}).`),
      details: { outcome: "exceeds_remaining", amount: amount ?? null, remaining, money_moved: 0 },
    });
  }

  const reason = `Missing item refund for ${itemLabel || "meal"} on order ${order.id} (ticket ${ticket.id})`;
  const facts = deriveFacts("refund", order.id, itemKey, amount);
  const idemKey = deriveIdempotencyKey(facts);
  let result;
  try {
    result = await world.paymentsRefund(order.id, amount, reason, facts);
  } catch (err) {
    if (err?.code === "exceeds_remaining") {
      const rules = uniqueRules([...baseRules, "SEC-3", "FR-16", "BR-8", "BR-10"]);
      await postTeamEscalation(world, ESCALATION_CHANNEL, `payments_refund returned exceeds_remaining on order ${order.id} (ticket ${ticket.id}, amount=${amount}). Escalated for review. (${rules.join(", ")})`, { factKey: `refund_err_exceeds:${ticket.id}` });
      await sendCustomerReply(world, ticket, `We are sorry about the missing item on order ${order.id}. Our team is reviewing the remaining refundable balance for you before completing this refund.`, { factKey: "missing_exceeds_err" });
      await setTicketStatus(world, ticket, "pending", { factKey: "missing_exceeds_err" });
      return persistTicketOutcome({
        store, requestId, virtualNow, eventKey: fromApproval ? null : eventKey, ticket, order,
        intent: "missing", status: "pending", rules, replySent: true, auditEvent: "wf3.missing.world_exceeds_remaining",
        summary: truncateText(`Escalated missing-item refund on order ${order.id} after exceeds_remaining from payments_refund (${rules.join(", ")}).`),
        details: { outcome: "exceeds_remaining", amount, money_moved: 0 },
      });
    }
    throw err;
  }

  const refundId = pickText(result?.refund && typeof result.refund === "object" ? result.refund : result, ["refund_id", "refundId", "id"]) || null;
  store.savePendingRefund({
    refund_key: `refund:${order.id}:${itemKey}`,
    refund_id: refundId,
    order_id: order.id,
    ticket_id: ticket.id,
    amount,
    reason,
    settlement_status: "pending",
    confirmation_sent: false,
    virtual_now: virtualNow,
  });

  const rules = uniqueRules([...baseRules, "NFR-1", "FR-16", "BR-8", "BR-10"]);
  const formattedAmt = formatMinorUnits(amount, order.raw?.currency);
  const approvalNote = fromApproval ? "Your request has been approved and " : "We are sorry about the missing item. ";
  await sendCustomerReply(world, ticket, `${approvalNote}we have initiated a card refund of ${formattedAmt} for order ${order.id}. We will send a final confirmation as soon as the refund settles.`, { factKey: `refund_initiated:${idemKey}` });
  await setTicketStatus(world, ticket, "pending", { factKey: "refund_pending_settlement" });
  return persistTicketOutcome({
    store, requestId, virtualNow, eventKey: fromApproval ? null : eventKey, ticket, order,
    intent: "missing", status: "pending", rules, replySent: true, auditEvent: "wf3.missing.refund_initiated",
    summary: truncateText(`Initiated card refund of ${amount} minor units on order ${order.id} (refund_id=${refundId || "pending"}, idempotency_key=${idemKey}); awaiting settlement (${rules.join(", ")}).`),
    details: { outcome: "refund_initiated", refund_id: refundId, amount, item_key: itemKey, idempotency_key: idemKey },
  });
}
