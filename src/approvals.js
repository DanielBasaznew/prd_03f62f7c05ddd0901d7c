import { DEFAULT_TIMEZONE, OFFICE_APPROVAL_CHANNEL } from "./config.js";
import { getLocalParts, deriveDeliveryDayFromOrder, evaluateCutoff } from "./clock.js";
import { normalizeOrder, normalizeSubscription, normalizeTicket, pickText } from "./normalize.js";
import { resolveMealPriceAndItem, toStrictMinorUnits } from "./money.js";
import { readCutoffSchedule } from "./policy.js";
import { sendCustomerReply, setTicketStatus } from "./comms.js";
import { deriveFacts, deriveIdempotencyKey } from "./tools.js";
import { handleBoxChange } from "./box-changes.js";
import { executeMissingItemRefund } from "./refunds.js";
import { executeSpoiledItemCredit } from "./settlements.js";
import { truncateText } from "./redact.js";

function uniqueRules(rules) {
  return [...new Set(rules)];
}

function isMonetaryAction(actionType) {
  return actionType === "missing" || actionType === "spoiled";
}

function extractApprovalId(result) {
  const rec = result?.approval && typeof result.approval === "object" ? result.approval : result;
  return pickText(rec, ["approval_id", "approvalId", "id"]);
}

function extractApprovalStatus(result) {
  const rec = result?.approval && typeof result.approval === "object" ? result.approval : result;
  return pickText(rec, ["status", "decision", "state"]).toLowerCase();
}

function resolveOfficeApprovalAmount({ actionType, order, ticket }) {
  if (!isMonetaryAction(actionType)) return { amount: 0, itemLabel: "", itemKey: "" };
  const resolved = resolveMealPriceAndItem({ order, ticket });
  return {
    amount: toStrictMinorUnits(resolved.amount) ?? 0,
    itemLabel: resolved.itemLabel,
    itemKey: resolved.itemKey,
  };
}

/**
 * WF-5: Gate all office- customer order, subscription, and payment mutations
 * behind Tomás's approval in #office-orders (FR-12, BR-7, SEC-3, AC-12).
 */
export async function requestOfficeApproval({
  world, store, requestId, virtualNow, eventKey, ticket, order, subscription, intent, cutoffEval,
}) {
  const actionType = intent.primary;
  const customerId = ticket.customer || order?.customer || subscription?.customer || "";
  const subject = ticket.id || order?.id || customerId;
  const { amount, itemLabel, itemKey } = resolveOfficeApprovalAmount({ actionType, order, ticket });
  const reasonParts = [
    `Office account (${customerId}) requested ${actionType}`,
    order?.id ? `on order ${order.id}` : null,
    subscription?.id ? `(subscription ${subscription.id})` : null,
    itemLabel ? `for item "${itemLabel}"` : null,
    amount > 0 ? `(amount ${amount} minor units)` : "(non-monetary change, amount 0)",
    `ticket ${ticket.id}`,
  ].filter(Boolean);
  const reason = truncateText(reasonParts.join(" "), 1800);

  const facts = deriveFacts("approval_request", OFFICE_APPROVAL_CHANNEL, subject, actionType, amount);
  const idemKey = deriveIdempotencyKey(facts);
  const approvalResult = await world.teamchatRequestApproval(
    OFFICE_APPROVAL_CHANNEL,
    subject,
    amount,
    reason,
    facts
  );
  const approvalId = extractApprovalId(approvalResult) || `pending:${ticket.id}:${actionType}`;

  store.savePendingApproval({
    approval_id: approvalId,
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    subscription_id: subscription?.id || order?.subscription_id || ticket.subscription_id || null,
    customer_id: customerId,
    action_type: actionType,
    params: {
      intent,
      amount,
      item_label: itemLabel,
      item_key: itemKey,
      has_photo: Boolean(ticket.has_photo),
      ticket_text: ticket.text,
      ticket_raw: ticket.raw,
    },
    amount,
    status: "pending",
    virtual_now: virtualNow,
  });

  const rules = uniqueRules(["FR-1", "FR-3", "WF-1", "WF-5", "FR-12", "BR-7", "SEC-3", "FR-16", "BR-8", "BR-10", "NFR-1"]);
  await sendCustomerReply(
    world,
    ticket,
    `Thank you for reaching out. Because this request is for an office account (${customerId}), it requires approval in #office-orders before we can make any changes. We have submitted it for review and will update you as soon as a decision is made.`,
    { factKey: `office_pending:${approvalId}` }
  );
  await setTicketStatus(world, ticket, "pending", { factKey: `office_pending:${approvalId}` });

  const summary = truncateText(
    `Requested #office-orders approval (${approvalId}, subject=${subject}, amount=${amount}, action=${actionType}, idempotency_key=${idemKey}) for office account ${customerId}; no mutations performed yet (${rules.join(", ")}).`
  );
  store.upsertTicketRecord({
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    customer_id: customerId,
    intent: actionType,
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
    status: "deferred",
    summary,
    request_id: requestId,
    virtual_now: virtualNow,
    details: { approval_id: approvalId, action_type: actionType, amount, subject, idempotency_key: idemKey },
  });
  store.logAudit({
    request_id: requestId,
    ticket_id: ticket.id,
    order_id: order?.id || null,
    approval_id: approvalId,
    event: "wf5.approval_requested",
    outcome: "deferred",
    cutoff: cutoffEval,
    virtual_now: virtualNow,
    details: { channel: OFFICE_APPROVAL_CHANNEL, subject, amount, action_type: actionType, rules },
  });
  return { status: "deferred", summary };
}

async function verifyApprovalDecision(world, approvalId, payloadDecision) {
  let verified = payloadDecision;
  try {
    const raw = await world.teamchatGetApproval(approvalId);
    const remoteStatus = extractApprovalStatus(raw);
    if (remoteStatus === "pending" || remoteStatus === "approved" || remoteStatus === "rejected") {
      // Fail closed if remote record still says pending or contradicts an approval with rejection.
      if (remoteStatus === "pending") return { decision: "pending", source: "teamchat_get_approval" };
      if (remoteStatus === "rejected") return { decision: "rejected", source: "teamchat_get_approval" };
      verified = remoteStatus;
    }
  } catch (err) {
    const code = String(err?.code ?? "").toLowerCase();
    if (code !== "not_found" && code !== "approval_not_found") {
      throw err;
    }
  }
  return { decision: verified, source: "payload" };
}

/**
 * WF-5: Handle approval.decided ({approval_id, subject, amount, decision, by}).
 */
export async function handleApprovalDecidedEvent({ world, store, requestId, virtualNow, payload }) {
  const approvalId = pickText(payload, ["approval_id", "approvalId", "id"]);
  const subject = pickText(payload, ["subject"]);
  const by = pickText(payload, ["by", "approver", "decided_by"]) || "approver";
  const payloadDecision = pickText(payload, ["decision", "status"]).toLowerCase();

  if (!approvalId) {
    return { status: "rejected", summary: "Missing approval_id in approval.decided payload (FR-1)." };
  }

  const eventKey = `approval.decided:${approvalId}`;
  const prior = store.getProcessedEvent(eventKey);
  if (prior) {
    store.logAudit({ request_id: requestId, approval_id: approvalId, event: "approval.decided.idempotent_replay", outcome: prior.status, virtual_now: virtualNow });
    return { status: prior.status, summary: prior.summary };
  }

  const pending = store.getPendingApproval(approvalId) || store.findPendingApprovalBySubject(subject);
  if (!pending) {
    const summary = truncateText(`Received approval.decided for unknown approval ${approvalId} (${payloadDecision || "unknown"}); no mutations performed (FR-1, FR-13, WF-5, NFR-1).`);
    store.saveProcessedEvent({ event_key: eventKey, kind: "approval.decided", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    store.logAudit({ request_id: requestId, approval_id: approvalId, event: "wf5.approval_unknown", outcome: "handled", virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  if (pending.status === "approved" || pending.status === "rejected") {
    const summary = truncateText(`Approval ${approvalId} already decided (${pending.status}); ignored duplicate delivery (FR-1, FR-13, WF-5, NFR-1).`);
    store.saveProcessedEvent({ event_key: eventKey, kind: "approval.decided", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    return { status: "handled", summary };
  }

  const { decision } = await verifyApprovalDecision(world, approvalId, payloadDecision);
  if (decision === "pending") {
    const summary = truncateText(`Approval ${approvalId} is still pending in teamchat_get_approval; deferred execution (FR-13, BR-7, WF-5).`);
    return { status: "deferred", summary };
  }

  const ticket = pending.ticket_id
    ? normalizeTicket(await world.helpdeskGetTicket(pending.ticket_id), pending.ticket_id)
    : null;

  if (decision === "rejected") {
    store.updatePendingApprovalDecision({ approval_id: pending.approval_id, status: "rejected", decision_by: by, decided_at: virtualNow });
    const rules = uniqueRules(["FR-1", "FR-13", "WF-5", "BR-7", "FR-16", "BR-8", "BR-10", "NFR-1"]);
    if (ticket && !ticket.merged_into) {
      await sendCustomerReply(world, ticket, `Thank you for your patience. Your office-account ${pending.action_type} request was not approved by ${by}, so no changes or refunds have been made.`, { factKey: `approval_rejected:${approvalId}` });
      await setTicketStatus(world, ticket, "closed", { factKey: `approval_rejected:${approvalId}` });
    }
    store.recordWeeklyPackingEvent({
      week: getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek,
      event_type: "exception",
      ticket_id: pending.ticket_id,
      order_id: pending.order_id,
      subscription_id: pending.subscription_id,
      rolled_over: false,
      details: { intent: pending.action_type, reason: "approval_rejected", approval_id: approvalId },
      virtual_now: virtualNow,
    });
    const summary = truncateText(`Approval ${approvalId} rejected by ${by} for ticket ${pending.ticket_id || "none"}; zero mutations performed and ticket closed (${rules.join(", ")}).`);
    if (pending.ticket_id) {
      store.upsertTicketRecord({ ticket_id: pending.ticket_id, order_id: pending.order_id, customer_id: pending.customer_id, intent: pending.action_type, status: "closed", reply_sent: true, rules, summary, virtual_now: virtualNow });
    }
    store.saveProcessedEvent({ event_key: eventKey, kind: "approval.decided", status: "handled", summary, request_id: requestId, virtual_now: virtualNow, details: { decision: "rejected", by, action_type: pending.action_type } });
    store.logAudit({ request_id: requestId, ticket_id: pending.ticket_id, order_id: pending.order_id, approval_id: approvalId, event: "wf5.approval_rejected", outcome: "closed", virtual_now: virtualNow, details: { by, rules } });
    return { status: "handled", summary };
  }

  if (decision !== "approved") {
    return { status: "rejected", summary: truncateText(`Unrecognized approval decision "${decision}" for ${approvalId}; no mutations performed (FR-13, WF-5).`) };
  }

  // Approved: re-fetch live order/subscription and re-check ALL preconditions before executing once.
  const order = pending.order_id ? normalizeOrder(await world.ordersGet(pending.order_id), pending.order_id) : null;
  const subId = pending.subscription_id || order?.subscription_id || "";
  const subscription = subId ? normalizeSubscription(await world.ordersGetSubscription(subId), subId) : null;
  const effectiveTicket = ticket || normalizeTicket({ ticket_id: pending.ticket_id, customer: pending.customer_id, order_id: pending.order_id, text: pending.params?.ticket_text || "", has_photo: pending.params?.has_photo, ...(pending.params?.ticket_raw || {}) }, pending.ticket_id);
  if (pending.params?.has_photo && !effectiveTicket.has_photo) effectiveTicket.has_photo = true;
  const approvedAmount = toStrictMinorUnits(payload?.amount) ?? pending.amount;

  let execResult;
  if (pending.action_type === "missing") {
    execResult = await executeMissingItemRefund({
      world, store, requestId, virtualNow, eventKey: null, ticket: effectiveTicket, order, subscription,
      extraRules: ["FR-13", "WF-5", "BR-7"], fromApproval: true, approvedAmount,
    });
  } else if (pending.action_type === "spoiled") {
    execResult = await executeSpoiledItemCredit({
      world, store, requestId, virtualNow, eventKey: null, ticket: effectiveTicket, order, subscription,
      extraRules: ["FR-13", "WF-5", "BR-7"], fromApproval: true, approvedAmount,
    });
  } else {
    const schedule = await readCutoffSchedule(world);
    const deliveryDay = subscription?.delivery_day || deriveDeliveryDayFromOrder(order, "tuesday");
    const cutoffEval = evaluateCutoff({ virtualNow, deliveryDay, schedule });
    const intent = pending.params?.intent || { primary: pending.action_type, matchedIntents: [pending.action_type], injection: { detected: false } };
    execResult = await handleBoxChange({
      world, store, requestId, virtualNow, eventKey: null, ticket: effectiveTicket, order, subscription,
      intent, cutoffEval, policyRef: null, approvalVerified: true, extraRules: ["FR-13", "WF-5", "BR-7"],
    });
  }

  store.updatePendingApprovalDecision({ approval_id: pending.approval_id, status: "approved", decision_by: by, decided_at: virtualNow });
  const finalSummary = truncateText(`Approval ${approvalId} approved by ${by}: ${execResult.summary}`);
  store.saveProcessedEvent({ event_key: eventKey, kind: "approval.decided", status: "handled", summary: finalSummary, request_id: requestId, virtual_now: virtualNow, details: { decision: "approved", by, action_type: pending.action_type } });
  store.logAudit({ request_id: requestId, ticket_id: pending.ticket_id, order_id: pending.order_id, approval_id: approvalId, event: "wf5.approval_approved_executed", outcome: "handled", virtual_now: virtualNow, details: { by, action_type: pending.action_type } });
  return { status: "handled", summary: finalSummary };
}
