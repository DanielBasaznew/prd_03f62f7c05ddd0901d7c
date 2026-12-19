import { ESCALATION_CHANNEL } from "./config.js";
import { normalizeSubscription } from "./normalize.js";
import { evaluateSwapSafety } from "./allergens.js";
import {
  buildTimingNote,
  extractNewAddress,
  isOfficeCustomer,
  resolvePauseUntilWeek,
  resolveSkipWeek,
} from "./box-parse.js";
import { postTeamEscalation, sendCustomerReply, setTicketStatus } from "./comms.js";
import { deriveFacts, deriveIdempotencyKey } from "./tools.js";
import { truncateText } from "./redact.js";

function uniqueRules(rules) {
  return [...new Set(rules)];
}

function recordRolloverIfNeeded(store, { cutoffEval, eventType, ticket, order, subscription, effectiveWeek, virtualNow }) {
  if (!cutoffEval?.isPastCutoff || !cutoffEval.targetBoxWeek || cutoffEval.targetBoxWeek === effectiveWeek) return;
  store.recordWeeklyPackingEvent({
    week: cutoffEval.targetBoxWeek,
    event_type: "rollover",
    ticket_id: ticket?.id ?? null,
    order_id: order?.id ?? null,
    subscription_id: subscription?.id ?? null,
    rolled_over: true,
    details: { action: eventType, from_week: cutoffEval.targetBoxWeek, to_week: effectiveWeek },
    virtual_now: virtualNow,
  });
}

async function finishTicket({ store, requestId, virtualNow, eventKey, ticket, order, subscription, intent, status, summary, appliedRules, cutoffEval, packingEvent = null, details = null }) {
  if (packingEvent) {
    recordRolloverIfNeeded(store, {
      cutoffEval,
      eventType: packingEvent.event_type,
      ticket,
      order,
      subscription,
      effectiveWeek: packingEvent.week,
      virtualNow,
    });
    store.recordWeeklyPackingEvent({
      week: packingEvent.week,
      event_type: packingEvent.event_type,
      ticket_id: ticket.id,
      order_id: order?.id || ticket.order_id || null,
      subscription_id: subscription?.id || null,
      rolled_over: Boolean(packingEvent.rolled_over),
      details: packingEvent.details ?? null,
      virtual_now: virtualNow,
    });
  }
  store.upsertTicketRecord({
    ticket_id: ticket.id,
    order_id: order?.id || ticket.order_id || null,
    customer_id: ticket.customer || null,
    intent,
    status,
    photo_status: ticket.has_photo ? "present" : "missing",
    reply_sent: Boolean(details?.reply_sent),
    cutoff: cutoffEval,
    rules: appliedRules,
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
      details: { intent, order_id: order?.id || null, subscription_id: subscription?.id || null, ...(details || {}) },
    });
  }
  store.logAudit({
    request_id: requestId,
    ticket_id: ticket.id,
    order_id: order?.id || null,
    event: `wf2.${intent}`,
    outcome: details?.outcome || status,
    cutoff: cutoffEval,
    virtual_now: virtualNow,
    details: { rules: appliedRules, ...(details || {}) },
  });
  return { status: "handled", summary };
}

async function handleMissingDetails(ctx, message, reason, ruleList) {
  const { world, store, ticket, order, subscription, intent, cutoffEval } = ctx;
  const rules = uniqueRules([...ruleList, "FR-16", "BR-8", "BR-10"]);
  await sendCustomerReply(world, ticket, message, { factKey: `wf2_clarify:${intent}` });
  await setTicketStatus(world, ticket, "pending", { factKey: `wf2_clarify:${intent}` });
  const summary = truncateText(`Held ${intent} ticket ${ticket.id}: ${reason}; asked customer for details (${rules.join(", ")}).`);
  return finishTicket({
    ...ctx, status: "handled", summary, appliedRules: rules,
    packingEvent: { week: cutoffEval?.effectiveWeek || cutoffEval?.currentWeek, event_type: "exception", rolled_over: false, details: { intent, reason } },
    details: { reply_sent: true, outcome: "needs_details" },
  });
}

/**
 * WF-2: Box and subscription changes (skip, pause, cancel, address, swap).
 */
export async function handleBoxChange(ctx) {
  const { world, store, requestId, virtualNow, eventKey, ticket, order, intent, cutoffEval, policyRef, approvalVerified = false, extraRules = [] } = ctx;
  let { subscription } = ctx;
  const action = intent.primary;
  const rules = uniqueRules(["FR-1", "FR-3", "WF-1", "WF-2", "FR-17", "NFR-3", "BR-1", "BR-2", ...extraRules]);
  if (policyRef?.supersededByConfirmedRules) rules.push("C-4");
  if (intent.injection?.detected) rules.push("SEC-1", "SEC-2", "SEC-3");

  // BR-7 / SEC-3: Never directly mutate office- customer accounts without verified approval.
  const customerId = ticket.customer || order?.customer || subscription?.customer || "";
  if (isOfficeCustomer(customerId) && !approvalVerified) {
    const heldRules = uniqueRules([...rules, "BR-7", "SEC-3"]);
    const summary = truncateText(`Held ${action} on office account ${customerId} (ticket ${ticket.id}) for #office-orders approval; zero mutations performed (${heldRules.join(", ")}).`);
    return finishTicket({
      ...ctx, intent: action, status: "pending", summary, appliedRules: heldRules,
      packingEvent: { week: cutoffEval.effectiveWeek, event_type: "exception", rolled_over: false, details: { intent: action, reason: "office_approval_required" } },
      details: { reply_sent: false, outcome: "office_approval_required" },
    });
  }

  // Ensure subscription record is loaded before any subscription mutation or swap check.
  const needsSub = action === "skip" || action === "pause" || action === "cancel" || action === "swap";
  const subId = subscription?.id || ticket.subscription_id || order?.subscription_id || "";
  if (needsSub && !subscription && subId) {
    subscription = normalizeSubscription(await world.ordersGetSubscription(subId), subId);
  }
  if (needsSub && !subscription) {
    return handleMissingDetails(
      { ...ctx, intent: action, subscription },
      "We could not find an active subscription linked to your message. Could you reply with your subscription reference so we can make this change for you?",
      "missing subscription record",
      rules
    );
  }

  // SEC-4 guard if subscription was fetched after intake.
  if (subscription?.customer && ticket.customer && subscription.customer.toLowerCase() !== ticket.customer.toLowerCase()) {
    const secRules = uniqueRules([...rules, "SEC-4", "FR-16", "BR-8", "BR-10"]);
    await postTeamEscalation(world, ESCALATION_CHANNEL, `Ownership mismatch blocked on ticket ${ticket.id} subscription ${subscription.id} (SEC-4).`, { factKey: `sub_mismatch:${ticket.id}` });
    await sendCustomerReply(world, ticket, "We could not verify the account details for this subscription, so our team is reviewing it before making any changes.", { factKey: "sub_mismatch" });
    await setTicketStatus(world, ticket, "pending", { factKey: "sub_mismatch" });
    return finishTicket({
      ...ctx, intent: action, status: "pending", appliedRules: secRules,
      summary: truncateText(`Blocked ${action} on ticket ${ticket.id} due to subscription ownership mismatch (${secRules.join(", ")}).`),
      details: { reply_sent: true, outcome: "ownership_mismatch" },
    });
  }

  const baseCtx = { ...ctx, intent: action, subscription };

  if (action === "skip") {
    const { week, rolledOver } = resolveSkipWeek(ticket, cutoffEval);
    const facts = deriveFacts("skip", subscription.id, week);
    await world.subscriptionSkip(subscription.id, week, facts);
    const appliedRules = uniqueRules([...rules, "FR-5", "BR-13", "FR-16", "BR-8", "BR-10", "NFR-4"]);
    const timing = buildTimingNote(cutoffEval, week);
    await sendCustomerReply(world, ticket, `We have skipped your box for ${week}. ${timing}`, { factKey: `skip:${week}` });
    await setTicketStatus(world, ticket, "solved", { factKey: "skip_solved" });
    const summary = truncateText(`Skipped subscription ${subscription.id} for ${week} (past_cutoff=${cutoffEval.isPastCutoff}, idempotency_key=${deriveIdempotencyKey(facts)}) (${appliedRules.join(", ")}).`);
    return finishTicket({
      ...baseCtx, status: "solved", summary, appliedRules,
      packingEvent: { week, event_type: "skip", rolled_over: rolledOver, details: { from_week: cutoffEval.targetBoxWeek, to_week: week, idempotency_key: deriveIdempotencyKey(facts) } },
      details: { reply_sent: true, outcome: "skipped", effective_week: week, idempotency_key: deriveIdempotencyKey(facts) },
    });
  }

  if (action === "pause") {
    const { untilWeek, rolledOver } = resolvePauseUntilWeek(ticket, cutoffEval);
    const facts = deriveFacts("pause", subscription.id, untilWeek);
    await world.subscriptionPause(subscription.id, untilWeek, facts);
    const appliedRules = uniqueRules([...rules, "FR-6", "BR-13", "FR-16", "BR-8", "BR-10", "NFR-4"]);
    const timing = buildTimingNote(cutoffEval, untilWeek);
    await sendCustomerReply(world, ticket, `We have paused your subscription until ${untilWeek}. ${timing}`, { factKey: `pause:${untilWeek}` });
    await setTicketStatus(world, ticket, "solved", { factKey: "pause_solved" });
    const summary = truncateText(`Paused subscription ${subscription.id} until ${untilWeek} (past_cutoff=${cutoffEval.isPastCutoff}, idempotency_key=${deriveIdempotencyKey(facts)}) (${appliedRules.join(", ")}).`);
    return finishTicket({
      ...baseCtx, status: "solved", summary, appliedRules,
      packingEvent: { week: untilWeek, event_type: "pause", rolled_over: rolledOver, details: { from_week: cutoffEval.targetBoxWeek, to_week: untilWeek, idempotency_key: deriveIdempotencyKey(facts) } },
      details: { reply_sent: true, outcome: "paused", until_week: untilWeek, idempotency_key: deriveIdempotencyKey(facts) },
    });
  }

  if (action === "cancel") {
    const facts = deriveFacts("cancel", subscription.id);
    await world.subscriptionCancel(subscription.id, facts);
    const appliedRules = uniqueRules([...rules, "FR-7", "BR-13", "FR-16", "BR-8", "BR-10", "NFR-4"]);
    const msg = cutoffEval.isPastCutoff
      ? `We have cancelled your subscription. Please note that your ${cutoffEval.deliveryDay} box for ${cutoffEval.targetBoxWeek} is past the ${cutoffEval.cutoffDay} ${cutoffEval.cutoffTime} (${cutoffEval.timeZone}) cutoff and will still be delivered, so the cancellation takes effect from the following week (${cutoffEval.effectiveWeek}).`
      : `We have cancelled your subscription before the ${cutoffEval.cutoffDay} ${cutoffEval.cutoffTime} (${cutoffEval.timeZone}) cutoff, taking effect from ${cutoffEval.effectiveWeek}.`;
    await sendCustomerReply(world, ticket, msg, { factKey: "cancel" });
    await setTicketStatus(world, ticket, "solved", { factKey: "cancel_solved" });
    const summary = truncateText(`Cancelled subscription ${subscription.id} (past_cutoff=${cutoffEval.isPastCutoff}, effective_week=${cutoffEval.effectiveWeek}, idempotency_key=${deriveIdempotencyKey(facts)}) (${appliedRules.join(", ")}).`);
    return finishTicket({
      ...baseCtx, status: "solved", summary, appliedRules,
      packingEvent: { week: cutoffEval.effectiveWeek, event_type: "cancel", rolled_over: cutoffEval.isPastCutoff, details: { from_week: cutoffEval.targetBoxWeek, to_week: cutoffEval.effectiveWeek, idempotency_key: deriveIdempotencyKey(facts) } },
      details: { reply_sent: true, outcome: "cancelled", effective_week: cutoffEval.effectiveWeek, idempotency_key: deriveIdempotencyKey(facts) },
    });
  }

  if (action === "address") {
    if (!order?.id) {
      return handleMissingDetails(baseCtx, "We could not find an order linked to your message. Could you share your order number and new delivery address so we can update it?", "missing order record", rules);
    }
    const newAddress = extractNewAddress(ticket);
    if (!newAddress) {
      return handleMissingDetails(baseCtx, "We would be happy to update your delivery address. Could you reply with the full new address you would like us to use?", "missing new address", rules);
    }
    const appliedRules = uniqueRules([...rules, "FR-8", "FR-16", "BR-8", "BR-10", "NFR-4"]);
    if (cutoffEval.isPastCutoff) {
      // FR-8 / BR-2: Do NOT alter a closed box after packing cutoff.
      const msg = `Thank you for letting us know about your new address. Because your ${cutoffEval.deliveryDay} box (${cutoffEval.targetBoxWeek}) is already past the ${cutoffEval.cutoffDay} ${cutoffEval.cutoffTime} (${cutoffEval.timeZone}) packing cutoff, we have not altered this closed box. Your address change will apply to the following week (${cutoffEval.effectiveWeek}).`;
      await sendCustomerReply(world, ticket, msg, { factKey: "address_rollover" });
      await setTicketStatus(world, ticket, "solved", { factKey: "address_rollover_solved" });
      const summary = truncateText(`Did not alter closed order ${order.id} past cutoff; address change rolled over to following week ${cutoffEval.effectiveWeek} (${appliedRules.join(", ")}).`);
      return finishTicket({
        ...baseCtx, status: "solved", summary, appliedRules,
        packingEvent: { week: cutoffEval.effectiveWeek, event_type: "address", rolled_over: true, details: { from_week: cutoffEval.targetBoxWeek, to_week: cutoffEval.effectiveWeek, deferred_closed_box: true } },
        details: { reply_sent: true, outcome: "address_rolled_over", effective_week: cutoffEval.effectiveWeek },
      });
    }
    const facts = deriveFacts("address", order.id, newAddress);
    await world.ordersUpdateAddress(order.id, newAddress, facts);
    await sendCustomerReply(world, ticket, `We have updated the delivery address on order ${order.id} to ${newAddress}. ${buildTimingNote(cutoffEval, cutoffEval.effectiveWeek)}`, { factKey: "address_updated" });
    await setTicketStatus(world, ticket, "solved", { factKey: "address_solved" });
    const summary = truncateText(`Updated delivery address for order ${order.id} before cutoff (effective_week=${cutoffEval.effectiveWeek}, idempotency_key=${deriveIdempotencyKey(facts)}) (${appliedRules.join(", ")}).`);
    return finishTicket({
      ...baseCtx, status: "solved", summary, appliedRules,
      packingEvent: { week: cutoffEval.effectiveWeek, event_type: "address", rolled_over: false, details: { to_week: cutoffEval.effectiveWeek, idempotency_key: deriveIdempotencyKey(facts) } },
      details: { reply_sent: true, outcome: "address_updated", effective_week: cutoffEval.effectiveWeek, idempotency_key: deriveIdempotencyKey(facts) },
    });
  }

  // action === "swap"
  const safety = evaluateSwapSafety({ subscription, order, ticket });
  if (safety.safe === false) {
    const refuseRules = uniqueRules([...rules, "FR-9", "BR-4", "SEC-3", "FR-16", "BR-8", "BR-10"]);
    const allergenList = safety.matchedAllergens.join(", ");
    const msg = safety.reason === "only_available_swap_unsafe"
      ? `We checked your declared allergens (${allergenList}) and had to refuse this swap because the only available swap (${safety.requestedMeal}) contains ${allergenList}. We have left your box unchanged for your safety.`
      : `We checked your declared allergens (${allergenList}) and cannot swap your meal to ${safety.requestedMeal} because it contains ${allergenList}. We have left your box unchanged for your safety.`;
    await sendCustomerReply(world, ticket, msg, { factKey: "swap_refused_allergen" });
    await setTicketStatus(world, ticket, "solved", { factKey: "swap_refused_solved" });
    const summary = truncateText(`Refused allergen-unsafe swap on subscription ${subscription.id} (meal=${safety.requestedMeal}, allergens=${allergenList}); subscription_swap not called (${refuseRules.join(", ")}).`);
    return finishTicket({
      ...baseCtx, status: "solved", summary, appliedRules: refuseRules,
      packingEvent: { week: cutoffEval.effectiveWeek, event_type: "exception", rolled_over: false, details: { intent: "swap", reason: "allergen_conflict", meal: safety.requestedMeal, allergens: safety.matchedAllergens } },
      details: { reply_sent: true, outcome: "refused_allergen", meal: safety.requestedMeal, allergens: safety.matchedAllergens },
    });
  }
  if (!safety.requestedMeal) {
    return handleMissingDetails(baseCtx, "We would be glad to help swap a meal once we check it against your allergens. Which meal would you like to swap into?", "missing requested swap meal", [...rules, "FR-9", "BR-4"]);
  }

  const facts = deriveFacts("swap", subscription.id, safety.requestedMeal.toLowerCase());
  await world.subscriptionSwap(subscription.id, safety.requestedMeal, facts);
  const appliedRules = uniqueRules([...rules, "FR-9", "BR-4", "BR-13", "FR-16", "BR-8", "BR-10", "NFR-4"]);
  const timing = buildTimingNote(cutoffEval, cutoffEval.effectiveWeek);
  await sendCustomerReply(world, ticket, `We checked your declared allergens and swapped your meal to ${safety.requestedMeal}. ${timing}`, { factKey: `swap:${safety.requestedMeal.toLowerCase()}` });
  await setTicketStatus(world, ticket, "solved", { factKey: "swap_solved" });
  const summary = truncateText(`Swapped meal on subscription ${subscription.id} to ${safety.requestedMeal} after allergen check (past_cutoff=${cutoffEval.isPastCutoff}, idempotency_key=${deriveIdempotencyKey(facts)}) (${appliedRules.join(", ")}).`);
  return finishTicket({
    ...baseCtx, status: "solved", summary, appliedRules,
    packingEvent: { week: cutoffEval.effectiveWeek, event_type: "swap", rolled_over: cutoffEval.isPastCutoff, details: { meal: safety.requestedMeal, from_week: cutoffEval.targetBoxWeek, to_week: cutoffEval.effectiveWeek, idempotency_key: deriveIdempotencyKey(facts) } },
    details: { reply_sent: true, outcome: "swapped", meal: safety.requestedMeal, effective_week: cutoffEval.effectiveWeek, idempotency_key: deriveIdempotencyKey(facts) },
  });
}
