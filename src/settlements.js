import { DEFAULT_TIMEZONE, ESCALATION_CHANNEL } from "./config.js";
import { getLocalParts } from "./clock.js";
import { normalizePayment, normalizeTicket, pickMinorAmount, pickText } from "./normalize.js";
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

/**
 * WF-4: Execute spoiled-item store credit (never cash), requiring photo evidence.
 */
export async function executeSpoiledItemCredit({
  world, store, requestId, virtualNow, eventKey = null, ticket, order, subscription = null,
  payment = null, extraRules = [], fromApproval = false, approvedAmount = null,
}) {
  const baseRules = ["FR-1", "FR-3", "WF-1", "WF-4", "FR-11", "BR-6", "BR-12", ...extraRules];

  if (!order?.id) {
    const rules = uniqueRules([...baseRules, "FR-16", "BR-8", "BR-10"]);
    await sendCustomerReply(world, ticket, "We are sorry to hear an item arrived spoiled. Could you reply with your order reference and a photo of the item so we can arrange store credit for you?", { factKey: "spoiled_need_order" });
    await setTicketStatus(world, ticket, "pending", { factKey: "spoiled_need_order" });
    const summary = truncateText(`Held spoiled-item ticket ${ticket.id}: missing order record (${rules.join(", ")}).`);
    store.upsertTicketRecord({ ticket_id: ticket.id, order_id: null, customer_id: ticket.customer || null, intent: "spoiled", status: "pending", photo_status: ticket.has_photo ? "present" : "missing", reply_sent: true, rules, summary, virtual_now: virtualNow });
    if (eventKey && !fromApproval) store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  const hold = checkOrderMoneyHold(order, "credit");
  if (hold.held) {
    const rules = uniqueRules([...baseRules, "BR-9", "FR-16", "BR-8", "BR-10"]);
    await postTeamEscalation(
      world,
      ESCALATION_CHANNEL,
      `Hold (${hold.reason}) on ticket ${ticket.id} (order ${order.id}): automatic store credit blocked pending accounts review. (${rules.join(", ")})`,
      { factKey: `hold_${hold.reason}:${ticket.id}` }
    );
    await sendCustomerReply(world, ticket, `Thank you for letting us know. Because order ${order.id} is marked final sale, we cannot issue automatic store credit, so our accounts team is reviewing this for you.`, { factKey: `hold_${hold.reason}:spoiled` });
    await setTicketStatus(world, ticket, "pending", { factKey: `hold_${hold.reason}:spoiled` });
    store.recordWeeklyPackingEvent({ week: getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek, event_type: "exception", ticket_id: ticket.id, order_id: order.id, subscription_id: subscription?.id || null, rolled_over: false, details: { intent: "spoiled", reason: hold.reason }, virtual_now: virtualNow });
    const summary = truncateText(`Held spoiled-item credit on ${hold.reason} order ${order.id} (ticket ${ticket.id}); zero money moved and escalated (${rules.join(", ")}).`);
    store.upsertTicketRecord({ ticket_id: ticket.id, order_id: order.id, customer_id: ticket.customer || null, intent: "spoiled", status: "pending", photo_status: ticket.has_photo ? "present" : "missing", reply_sent: true, rules, summary, virtual_now: virtualNow });
    if (eventKey && !fromApproval) store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  // BR-6: Photo evidence MUST be present before moving money.
  if (!ticket.has_photo) {
    const rules = uniqueRules([...baseRules, "FR-16", "BR-8", "BR-10"]);
    await sendCustomerReply(world, ticket, `We are really sorry to hear an item in order ${order.id} arrived spoiled. Could you please reply with a quick photo of the item so we can issue store credit straight away?`, { factKey: "spoiled_request_photo" });
    await setTicketStatus(world, ticket, "pending", { factKey: "spoiled_request_photo" });
    const summary = truncateText(`Awaiting photo for spoiled-item ticket ${ticket.id} (order ${order.id}); no payment tool called (${rules.join(", ")}).`);
    store.upsertTicketRecord({ ticket_id: ticket.id, order_id: order.id, customer_id: ticket.customer || null, intent: "spoiled", status: "pending", photo_status: "missing", reply_sent: true, rules, summary, virtual_now: virtualNow });
    if (eventKey && !fromApproval) store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    store.logAudit({ request_id: requestId, ticket_id: ticket.id, order_id: order.id, event: "wf4.spoiled.photo_required", outcome: "pending", virtual_now: virtualNow, details: { rules, money_moved: 0 } });
    return { status: "handled", summary };
  }

  const livePayment = payment && !fromApproval ? payment : normalizePayment(await world.paymentsGet(order.id), order.id);
  const priceInfo = resolveMealPriceAndItem({ order, ticket });
  const amount = fromApproval && toStrictMinorUnits(approvedAmount) > 0 ? toStrictMinorUnits(approvedAmount) : priceInfo.amount;
  const { itemKey, itemLabel } = priceInfo;

  const prior = hasPriorRefundOrCredit({ store, orderId: order.id, payment: livePayment, itemKey, itemLabel, ticketId: ticket.id, kind: "credit" });
  if (prior.duplicate) {
    const rules = uniqueRules([...baseRules, "FR-16", "BR-8", "BR-10", "NFR-1"]);
    await sendCustomerReply(world, ticket, `We checked your order ${order.id} and store credit for this spoiled item has already been issued, so we have not duplicated it.`, { factKey: "spoiled_dup_credit" });
    await setTicketStatus(world, ticket, "solved", { factKey: "spoiled_dup_credit" });
    const summary = truncateText(`Skipped duplicate store credit on order ${order.id} (item=${itemKey}, source=${prior.source}) (${rules.join(", ")}).`);
    store.upsertTicketRecord({ ticket_id: ticket.id, order_id: order.id, customer_id: ticket.customer || null, intent: "spoiled", status: "solved", photo_status: "present", reply_sent: true, rules, summary, virtual_now: virtualNow });
    if (eventKey && !fromApproval) store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  if (!Number.isInteger(amount) || amount <= 0) {
    const rules = uniqueRules([...baseRules, "FR-16", "BR-8", "BR-10"]);
    await postTeamEscalation(world, ESCALATION_CHANNEL, `Spoiled-item credit escalated on ticket ${ticket.id} (order ${order.id}): could not determine valid integer minor-unit meal price. (${rules.join(", ")})`, { factKey: `spoiled_price:${ticket.id}` });
    await sendCustomerReply(world, ticket, `Thank you for sending the photo for order ${order.id}. Our team is double-checking the item price so we can issue your store credit accurately.`, { factKey: "spoiled_price_review" });
    await setTicketStatus(world, ticket, "pending", { factKey: "spoiled_price_review" });
    const summary = truncateText(`Escalated spoiled-item credit on order ${order.id}: unable to determine positive integer minor-unit meal price (${rules.join(", ")}).`);
    store.upsertTicketRecord({ ticket_id: ticket.id, order_id: order.id, customer_id: ticket.customer || null, intent: "spoiled", status: "pending", photo_status: "present", reply_sent: true, rules, summary, virtual_now: virtualNow });
    if (eventKey && !fromApproval) store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  const reason = `Photo-verified spoiled item store credit (never cash) for ${itemLabel || "meal"} on order ${order.id} (ticket ${ticket.id})`;
  const facts = deriveFacts("credit", order.id, itemKey, amount);
  const idemKey = deriveIdempotencyKey(facts);
  const result = await world.paymentsIssueCredit(order.id, amount, reason, facts);
  const creditId = pickText(result?.credit && typeof result.credit === "object" ? result.credit : result, ["credit_id", "creditId", "id"]) || null;

  store.saveIssuedCredit({ credit_key: `credit:${order.id}:${itemKey}`, credit_id: creditId, order_id: order.id, ticket_id: ticket.id, item_key: itemKey, amount, reason, virtual_now: virtualNow });

  const rules = uniqueRules([...baseRules, "BR-13", "NFR-1", "FR-16", "BR-8", "BR-10"]);
  const formattedAmt = formatMinorUnits(amount, order.raw?.currency);
  const approvalNote = fromApproval ? "Your request has been approved and, " : "Thank you for sending the photo. ";
  await sendCustomerReply(world, ticket, `${approvalNote}we have issued ${formattedAmt} in store credit (non-cash) against order ${order.id} for the spoiled item. Sorry again for the trouble!`, { factKey: `credit_issued:${idemKey}` });
  await setTicketStatus(world, ticket, "solved", { factKey: "spoiled_solved" });

  const summary = truncateText(`Issued non-cash store credit of ${amount} minor units on order ${order.id} with photo verified (idempotency_key=${idemKey}) (${rules.join(", ")}).`);
  store.upsertTicketRecord({ ticket_id: ticket.id, order_id: order.id, customer_id: ticket.customer || null, intent: "spoiled", status: "solved", photo_status: "present", reply_sent: true, rules, summary, virtual_now: virtualNow });
  if (eventKey && !fromApproval) {
    store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow, details: { intent: "spoiled", order_id: order.id, amount, credit_id: creditId, idempotency_key: idemKey } });
  }
  store.logAudit({ request_id: requestId, ticket_id: ticket.id, order_id: order.id, event: "wf4.spoiled.credit_issued", outcome: "solved", virtual_now: virtualNow, details: { amount, item_key: itemKey, credit_id: creditId, idempotency_key: idemKey, rules } });
  return { status: "handled", summary };
}

/**
 * WF-3: Handle refund.settled ({refund_id, order_id, amount, status}) idempotently.
 */
export async function handleRefundSettledEvent({ world, store, requestId, virtualNow, payload }) {
  const refundId = pickText(payload, ["refund_id", "refundId", "id"]);
  const orderId = pickText(payload, ["order_id", "orderId"]);
  const settlementStatus = pickText(payload, ["status"]).toLowerCase() || "settled";
  const amount = pickMinorAmount(payload?.amount);

  if (!refundId && !orderId) {
    return { status: "rejected", summary: "Missing refund_id/order_id in refund.settled payload (FR-1)." };
  }

  const eventKey = `refund.settled:${refundId || orderId}`;
  const prior = store.getProcessedEvent(eventKey);
  if (prior) {
    store.logAudit({ request_id: requestId, refund_id: refundId || null, order_id: orderId || null, event: "refund.settled.idempotent_replay", outcome: prior.status, virtual_now: virtualNow });
    return { status: prior.status, summary: prior.summary };
  }

  const pending = store.getPendingRefundByRefundOrOrder(refundId, orderId);
  if (pending && pending.settlement_status === "settled") {
    const summary = truncateText(`Refund ${refundId || pending.refund_id || pending.refund_key} for order ${pending.order_id} already settled; ignored duplicate delivery (FR-1, FR-14, WF-3, NFR-1).`);
    store.saveProcessedEvent({ event_key: eventKey, kind: "refund.settled", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  const rules = ["FR-1", "FR-14", "WF-3", "NFR-1"];
  if (pending?.ticket_id && (settlementStatus === "settled" || settlementStatus === "succeeded" || settlementStatus === "completed")) {
    const ticket = normalizeTicket(await world.helpdeskGetTicket(pending.ticket_id), pending.ticket_id);
    if (!pending.confirmation_sent && !ticket.merged_into) {
      const formattedAmt = formatMinorUnits(amount ?? pending.amount);
      await sendCustomerReply(world, ticket, `Good news: your card refund of ${formattedAmt} for order ${pending.order_id} has now settled. Thank you for your patience!`, { factKey: `refund_settled:${refundId || pending.refund_key}` });
      rules.push("FR-16", "BR-8");
    }
    if (ticket.status !== "closed" && ticket.status !== "solved") {
      await setTicketStatus(world, ticket, "solved", { factKey: `refund_settled:${refundId || pending.refund_key}` });
      rules.push("BR-10");
    }
    store.markRefundSettled({ refund_key: pending.refund_key, refund_id: refundId || null, confirmation_sent: true, settled_at: virtualNow });
    store.upsertTicketRecord({ ticket_id: pending.ticket_id, order_id: pending.order_id, status: ticket.status === "closed" ? "closed" : "solved", reply_sent: true, rules: uniqueRules(rules), virtual_now: virtualNow });
  } else if (pending && settlementStatus === "failed") {
    await postTeamEscalation(world, ESCALATION_CHANNEL, `Refund ${refundId || pending.refund_key} for order ${pending.order_id} reported status=${settlementStatus}. Needs accounts review. (FR-14, FR-16, WF-3)`, { factKey: `refund_failed:${refundId || pending.refund_key}` });
    rules.push("FR-16");
  }

  const summary = truncateText(`Recorded refund.settled for refund ${refundId || "unknown"} (order ${orderId || pending?.order_id || "unknown"}, status=${settlementStatus}) (${uniqueRules(rules).join(", ")}).`);
  store.saveProcessedEvent({ event_key: eventKey, kind: "refund.settled", status: "handled", summary, request_id: requestId, virtual_now: virtualNow, details: { refund_id: refundId || null, order_id: orderId || pending?.order_id || null, amount: amount ?? pending?.amount ?? null, settlement_status: settlementStatus } });
  store.logAudit({ request_id: requestId, ticket_id: pending?.ticket_id || null, order_id: orderId || pending?.order_id || null, refund_id: refundId || null, event: "wf3.refund.settled", outcome: settlementStatus, virtual_now: virtualNow, details: { rules: uniqueRules(rules) } });
  return { status: "handled", summary };
}
