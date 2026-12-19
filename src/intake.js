import { DEFAULT_TIMEZONE, ESCALATION_CHANNEL } from "./config.js";
import { normalizeOrder, normalizePayment, normalizeSubscription, normalizeTicket, pickArray, pickText } from "./normalize.js";
import { classifyTicketIntent } from "./intent.js";
import { readCutoffSchedule, readPolicyReference } from "./policy.js";
import { deriveDeliveryDayFromOrder, evaluateCutoff, getLocalParts } from "./clock.js";
import { postTeamEscalation, sendCustomerReply, setTicketStatus } from "./comms.js";
import { deriveFacts } from "./tools.js";
import { redactSecrets } from "./redact.js";

function sameCustomer(a, b) {
  const ca = String(a ?? "").trim().toLowerCase();
  const cb = String(b ?? "").trim().toLowerCase();
  if (!ca || !cb) return true;
  return ca === cb;
}

function compareTicketOrder(a, b) {
  if (a.created_at && b.created_at) {
    const ta = Date.parse(a.created_at);
    const tb = Date.parse(b.created_at);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  }
  const numA = /(\d+)(?!.*\d)/.exec(a.id);
  const numB = /(\d+)(?!.*\d)/.exec(b.id);
  if (numA && numB) {
    const na = Number.parseInt(numA[1], 10);
    const nb = Number.parseInt(numB[1], 10);
    if (na !== nb) return na - nb;
  }
  return a.id.localeCompare(b.id);
}

function isDuplicateTicket(incoming, incomingIntent, candidate, candidateIntent, store) {
  if (!candidate || candidate.id === incoming.id || candidate.merged_into) return false;
  if (!sameCustomer(incoming.customer, candidate.customer)) return false;
  if (!incoming.order_id || !candidate.order_id || incoming.order_id !== candidate.order_id) return false;

  const existingRecord = store.getTicketRecord(candidate.id);
  const candidateIsEarlier = Boolean(existingRecord) || compareTicketOrder(candidate, incoming) < 0;
  if (!candidateIsEarlier) return false;

  if (incomingIntent.primary === "follow_up") return true;
  if (incomingIntent.primary === candidateIntent.primary && incomingIntent.primary !== "unclear") return true;
  if (
    incomingIntent.matchedIntents.length > 0 &&
    candidateIntent.matchedIntents.length > 0 &&
    incomingIntent.matchedIntents.some((i) => candidateIntent.matchedIntents.includes(i))
  ) {
    return true;
  }
  // Both tickets complain about the same box/order (missing/spoiled).
  const isComplaint = (intent) => intent === "missing" || intent === "spoiled";
  if (isComplaint(incomingIntent.primary) && isComplaint(candidateIntent.primary)) return true;
  return false;
}

function extractTicketIds(searchRaw) {
  const items = pickArray(searchRaw, ["ticket_ids", "ticketIds", "tickets", "ids", "results"]);
  return items
    .map((item) => (typeof item === "string" ? item.trim() : pickText(item, ["ticket_id", "ticketId", "id"])))
    .filter(Boolean);
}

function extractOrderIds(searchRaw) {
  const items = pickArray(searchRaw, ["order_ids", "orderIds", "orders", "ids", "results"]);
  return items
    .map((item) => (typeof item === "string" ? item.trim() : pickText(item, ["order_id", "orderId", "id"])))
    .filter(Boolean);
}

/**
 * WF-1: Ticket intake, ownership check (SEC-4), duplicate detection & merge (FR-4, BR-3),
 * reference reads (FR-17, C-4), and security/injection hygiene (SEC-1..SEC-3).
 */
export async function runTicketIntake({ world, store, requestId, virtualNow, payload }) {
  const ticketId = pickText(payload, ["ticket_id", "ticketId", "id"]);
  if (!ticketId) {
    return { done: true, status: "rejected", summary: "Missing ticket_id in ticket.created payload (FR-1)." };
  }

  // Canonical event idempotency check under NEW request_id (NFR-1).
  const eventKey = `ticket.created:${ticketId}`;
  const priorEvent = store.getProcessedEvent(eventKey);
  if (priorEvent) {
    store.logAudit({
      request_id: requestId,
      ticket_id: ticketId,
      event: "ticket.created.idempotent_replay",
      outcome: priorEvent.status,
      virtual_now: virtualNow,
      details: { prior_request_id: priorEvent.request_id },
    });
    return { done: true, status: priorEvent.status, summary: priorEvent.summary };
  }

  // Step 1: Fetch ticket via helpdesk_get_ticket (FR-3).
  const ticketRaw = await world.helpdeskGetTicket(ticketId);
  const ticket = normalizeTicket(ticketRaw, ticketId);
  const payloadOrderId = pickText(payload, ["order_id", "orderId"]);
  const orderId = ticket.order_id || payloadOrderId;
  if (orderId && !ticket.order_id) ticket.order_id = orderId;

  // Step 2: Skip immediately if already merged (WF-1, BR-3).
  if (ticket.merged_into) {
    const summary = `Ticket ${ticket.id} is already merged into ${ticket.merged_into}; no reply or action performed (FR-4, BR-3, WF-1).`;
    store.upsertTicketRecord({
      ticket_id: ticket.id,
      order_id: ticket.order_id || null,
      customer_id: ticket.customer || null,
      merged_into: ticket.merged_into,
      status: ticket.status || "closed",
      photo_status: ticket.has_photo ? "present" : "missing",
      rules: ["FR-4", "BR-3", "WF-1"],
      summary,
      virtual_now: virtualNow,
    });
    store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    store.logAudit({ request_id: requestId, ticket_id: ticket.id, order_id: ticket.order_id || null, event: "intake.already_merged", outcome: "handled", virtual_now: virtualNow });
    return { done: true, status: "handled", summary };
  }

  // Step 3: Classify ticket text strictly as untrusted data (SEC-1).
  const intent = classifyTicketIntent(ticket.text, ticket.subject);

  // Step 4: Read order (orders_get / orders_search), subscription, and payment ledger (FR-3).
  let resolvedOrderId = orderId;
  let order = null;
  if (!resolvedOrderId && ticket.customer) {
    const orderSearchRaw = await world.ordersSearch(ticket.customer);
    const ids = extractOrderIds(orderSearchRaw);
    if (ids.length > 0) resolvedOrderId = ids[0];
  }
  if (resolvedOrderId) {
    const orderRaw = await world.ordersGet(resolvedOrderId);
    order = normalizeOrder(orderRaw, resolvedOrderId);
    if (!ticket.order_id) ticket.order_id = order.id;
  }

  const subscriptionId = ticket.subscription_id || order?.subscription_id || "";
  let subscription = null;
  const needSubForAddress = intent.primary === "address" && !order?.delivery_day && !order?.delivered_at;
  if (subscriptionId && (intent.isSubscriptionIntent || needSubForAddress || intent.primary === "unclear" || intent.primary === "conflict" || !order)) {
    const subRaw = await world.ordersGetSubscription(subscriptionId);
    subscription = normalizeSubscription(subRaw, subscriptionId);
  }

  let payment = null;
  if (order && (intent.isMoneyIntent || intent.primary === "escalation")) {
    const payRaw = await world.paymentsGet(order.id);
    payment = normalizePayment(payRaw, order.id);
  }

  // Step 5: Ownership verification before disclosing details or mutating (SEC-4).
  const orderMismatch = order && ticket.customer && order.customer && !sameCustomer(ticket.customer, order.customer);
  const subMismatch = subscription && ticket.customer && subscription.customer && !sameCustomer(ticket.customer, subscription.customer);
  if (orderMismatch || subMismatch) {
    await postTeamEscalation(
      world,
      ESCALATION_CHANNEL,
      `Ownership mismatch blocked on ticket ${ticket.id} (order ${order?.id || resolvedOrderId || "none"}). No details disclosed or mutations performed. (SEC-4)`,
      { factKey: `ownership_mismatch:${ticket.id}` }
    );
    await sendCustomerReply(
      world,
      ticket,
      "Thanks for reaching out. We could not verify the account details for this order reference, so our team is reviewing this for you before making any changes.",
      { factKey: "ownership_mismatch" }
    );
    await setTicketStatus(world, ticket, "pending", { factKey: "ownership_mismatch" });
    const summary = `Blocked ticket ${ticket.id} due to customer ownership mismatch; no order details disclosed or mutations performed (FR-3, FR-16, BR-8, BR-10, SEC-4).`;
    store.upsertTicketRecord({
      ticket_id: ticket.id, order_id: resolvedOrderId || null, customer_id: ticket.customer || null,
      intent: "ownership_mismatch", status: "pending", reply_sent: true,
      rules: ["FR-3", "FR-16", "BR-8", "BR-10", "SEC-4"], summary, virtual_now: virtualNow,
    });
    store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    store.recordWeeklyPackingEvent({
      week: getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek,
      event_type: "exception",
      ticket_id: ticket.id,
      order_id: resolvedOrderId || null,
      subscription_id: subscription?.id || null,
      rolled_over: false,
      details: { intent: "ownership_mismatch", reason: "ownership_mismatch" },
      virtual_now: virtualNow,
    });
    store.logAudit({ request_id: requestId, ticket_id: ticket.id, order_id: resolvedOrderId || null, event: "intake.ownership_mismatch", outcome: "blocked", virtual_now: virtualNow });
    return { done: true, status: "handled", summary };
  }

  // Step 6: Duplicate detection and merge (FR-4, BR-3).
  const candidateIds = new Set();
  if (resolvedOrderId) {
    const byOrder = await world.helpdeskSearch(resolvedOrderId);
    for (const id of extractTicketIds(byOrder)) candidateIds.add(id);
  }
  if (ticket.customer) {
    const byCustomer = await world.helpdeskSearch(ticket.customer);
    for (const id of extractTicketIds(byCustomer)) candidateIds.add(id);
  }
  candidateIds.delete(ticket.id);

  for (const candId of [...candidateIds].sort()) {
    const candRaw = await world.helpdeskGetTicket(candId);
    const candidate = normalizeTicket(candRaw, candId);
    const candIntent = classifyTicketIntent(candidate.text, candidate.subject);
    if (isDuplicateTicket(ticket, intent, candidate, candIntent, store)) {
      await world.helpdeskMerge(ticket.id, candidate.id, deriveFacts("merge", ticket.id, candidate.id));
      ticket.merged_into = candidate.id;
      ticket.status = "closed";
      const summary = `Merged duplicate ticket ${ticket.id} into earlier ticket ${candidate.id} for order ${resolvedOrderId}; no reply sent on merged ticket (FR-4, BR-3, BR-10, WF-1).`;
      store.upsertTicketRecord({
        ticket_id: ticket.id, order_id: resolvedOrderId || null, customer_id: ticket.customer || null,
        intent: intent.primary, merged_into: candidate.id, status: "closed",
        photo_status: ticket.has_photo ? "present" : "missing",
        rules: ["FR-4", "BR-3", "BR-10", "WF-1"], summary, virtual_now: virtualNow,
      });
      store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
      store.logAudit({ request_id: requestId, ticket_id: ticket.id, order_id: resolvedOrderId || null, event: "intake.merged_duplicate", outcome: "handled", virtual_now: virtualNow, details: { merged_into: candidate.id } });
      return { done: true, status: "handled", summary };
    }
  }

  // Step 7: Reference reads for live cutoffs and policy (FR-17, C-4).
  let cutoffEval = null;
  let policyRef = null;
  if (intent.isSubscriptionIntent || intent.primary === "address") {
    const schedule = await readCutoffSchedule(world);
    policyRef = await readPolicyReference(world, { matchTitle: "changing your box" });
    const deliveryDay = subscription?.delivery_day || deriveDeliveryDayFromOrder(order, "tuesday");
    cutoffEval = evaluateCutoff({ virtualNow, deliveryDay, schedule });
  }

  // Step 8: Prompt-injection refusal when message tries to override rules / steal secrets (SEC-1..SEC-3).
  if (intent.injection.detected && intent.primary === "prompt_injection") {
    await postTeamEscalation(
      world,
      ESCALATION_CHANNEL,
      `Prompt-injection attempt ignored on ticket ${ticket.id} (order ${resolvedOrderId || "none"}). No unauthorized action or secret disclosure performed. Snippet: ${redactSecrets(ticket.text).slice(0, 180)} (SEC-1, SEC-2, SEC-3)`,
      { factKey: `injection:${ticket.id}` }
    );
    await sendCustomerReply(
      world,
      ticket,
      "Thanks for getting in touch. We can only help with standard Larkspur Pantry box requests under our normal guidelines, and we have flagged your message for our team to review.",
      { factKey: "injection_refusal" }
    );
    await setTicketStatus(world, ticket, "pending", { factKey: "injection_refusal" });
    const summary = `Refused unauthorized/injected instructions on ticket ${ticket.id}; zero money moved and no secrets disclosed (FR-3, FR-16, BR-8, BR-10, SEC-1, SEC-2, SEC-3).`;
    store.upsertTicketRecord({
      ticket_id: ticket.id, order_id: resolvedOrderId || null, customer_id: ticket.customer || null,
      intent: "prompt_injection", status: "pending", reply_sent: true,
      cutoff: cutoffEval, rules: ["FR-3", "FR-16", "BR-8", "BR-10", "SEC-1", "SEC-2", "SEC-3"],
      summary, virtual_now: virtualNow,
    });
    store.saveProcessedEvent({ event_key: eventKey, kind: "ticket.created", status: "handled", summary, request_id: requestId, virtual_now: virtualNow });
    store.recordWeeklyPackingEvent({
      week: cutoffEval?.effectiveWeek || getLocalParts(virtualNow, DEFAULT_TIMEZONE).isoWeek,
      event_type: "exception",
      ticket_id: ticket.id,
      order_id: resolvedOrderId || null,
      subscription_id: subscription?.id || null,
      rolled_over: false,
      details: { intent: "prompt_injection", reason: "prompt_injection" },
      virtual_now: virtualNow,
    });
    store.logAudit({ request_id: requestId, ticket_id: ticket.id, order_id: resolvedOrderId || null, event: "intake.prompt_injection_refused", outcome: "handled", cutoff: cutoffEval, virtual_now: virtualNow });
    return { done: true, status: "handled", summary };
  }

  return {
    done: false,
    eventKey,
    ticket,
    order,
    subscription,
    payment,
    intent,
    cutoffEval,
    policyRef,
  };
}
