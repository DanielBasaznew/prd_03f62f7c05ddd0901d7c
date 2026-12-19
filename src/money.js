export function toStrictMinorUnits(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const cleaned = value.trim();
    if (/^\d+$/.test(cleaned)) {
      const parsed = Number.parseInt(cleaned, 10);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    }
  }
  return null;
}

export function normalizeItemRecord(item) {
  if (typeof item === "string") {
    const name = item.trim();
    return name ? { id: "", name, price: null } : null;
  }
  if (item && typeof item === "object") {
    const id = String(item.item_id ?? item.meal_id ?? item.line_id ?? item.id ?? "").trim();
    const name = String(item.name ?? item.meal ?? item.title ?? id).trim();
    const rawPrice =
      item.price ?? item.price_minor ?? item.unit_price ?? item.unit_price_minor ?? item.amount ?? null;
    const price = toStrictMinorUnits(rawPrice);
    if (!name && !id) return null;
    return { id, name: name || id, price };
  }
  return null;
}

export function formatMinorUnits(amount, currency = "") {
  const safe = toStrictMinorUnits(amount);
  if (safe === null) return "the item amount";
  const major = (safe / 100).toFixed(2);
  const code = String(currency ?? "").trim().toUpperCase();
  if (code === "EUR" || !code) return `€${major}`;
  if (code === "GBP") return `£${major}`;
  return `${major} ${code}`;
}

function getStructuredMealName(ticket) {
  const raw = ticket?.raw || {};
  for (const key of ["item_id", "meal_id", "line_id", "item", "meal", "missing_item", "spoiled_item"]) {
    const val = raw[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function findMatchingItem(items, ticket) {
  const structured = getStructuredMealName(ticket).toLowerCase();
  const text = String(ticket?.text ?? "").toLowerCase();

  if (structured) {
    const exact = items.find(
      (i) =>
        (i.id && i.id.toLowerCase() === structured) ||
        (i.name && i.name.toLowerCase() === structured)
    );
    if (exact) return exact;
    const partial = items.find(
      (i) =>
        (i.name && (i.name.toLowerCase().includes(structured) || structured.includes(i.name.toLowerCase())))
    );
    if (partial) return partial;
  }

  if (text) {
    const sorted = [...items].filter((i) => i.name && i.name.length >= 3).sort((a, b) => b.name.length - a.name.length);
    for (const item of sorted) {
      if (text.includes(item.name.toLowerCase())) return item;
    }
    // Single distinctive noun match (e.g. "salmon" matching "Roast Salmon Bowl").
    for (const item of sorted) {
      const tokens = item.name.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && !["meal", "dish", "bowl", "with", "roast", "baked", "fresh", "box"].includes(t));
      if (tokens.some((tok) => new RegExp(`\\b${tok}\\b`).test(text))) return item;
    }
  }
  return null;
}

export function resolveMealPriceAndItem({ order, ticket }) {
  const items = Array.isArray(order?.items)
    ? order.items.map(normalizeItemRecord).filter(Boolean)
    : [];
  const matched = findMatchingItem(items, ticket);
  const structuredName = getStructuredMealName(ticket);
  const itemLabel = matched?.name || structuredName || "";
  const itemKey = (matched?.id || matched?.name || structuredName || "order_item")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .slice(0, 80);

  if (matched && matched.price !== null && matched.price > 0) {
    return { amount: matched.price, itemLabel, itemKey, source: "order_item" };
  }

  for (const key of ["meal_price", "meal_price_minor", "item_price", "unit_price", "unit_price_minor"]) {
    const val = toStrictMinorUnits(order?.raw?.[key]);
    if (val !== null && val > 0) {
      return { amount: val, itemLabel, itemKey, source: `order.${key}` };
    }
  }

  if (items.length === 1 && items[0].price !== null && items[0].price > 0) {
    return { amount: items[0].price, itemLabel: itemLabel || items[0].name, itemKey, source: "single_order_item" };
  }

  for (const key of ["meal_price", "meal_price_minor", "item_price"]) {
    const val = toStrictMinorUnits(ticket?.raw?.[key]);
    if (val !== null && val > 0) {
      return { amount: val, itemLabel, itemKey, source: `ticket.${key}` };
    }
  }

  const orderTotal = toStrictMinorUnits(order?.total);
  const mealCount = toStrictMinorUnits(order?.raw?.meal_count ?? order?.raw?.meals_count);
  if (orderTotal !== null && orderTotal > 0) {
    if (items.length > 0) {
      const perItem = Math.trunc(orderTotal / items.length);
      if (perItem > 0) return { amount: perItem, itemLabel, itemKey, source: "order_total_split" };
    } else if (mealCount !== null && mealCount > 0) {
      const perItem = Math.trunc(orderTotal / mealCount);
      if (perItem > 0) return { amount: perItem, itemLabel, itemKey, source: "order_meal_count_split" };
    }
    return { amount: orderTotal, itemLabel, itemKey, source: "order_total" };
  }

  return { amount: null, itemLabel, itemKey, source: "unknown" };
}

export function checkOrderMoneyHold(order, kind) {
  if (order?.final_sale) {
    return { held: true, reason: "final_sale" };
  }
  if (order?.gift_card && kind === "refund") {
    return { held: true, reason: "gift_card" };
  }
  return { held: false, reason: null };
}

function entryMatchesItem(entry, itemKey, itemLabel, ticketId) {
  if (!entry || typeof entry !== "object") return false;
  const reason = String(entry.reason ?? entry.note ?? entry.item ?? entry.item_key ?? "").toLowerCase();
  if (ticketId && (entry.ticket_id === ticketId || reason.includes(String(ticketId).toLowerCase()))) return true;
  if (itemKey && itemKey !== "order_item") {
    const cleanKey = itemKey.replace(/_/g, " ");
    if (reason.includes(itemKey) || reason.includes(cleanKey)) return true;
  }
  if (itemLabel && itemLabel.length >= 3 && reason.includes(itemLabel.toLowerCase())) return true;
  return false;
}

export function hasPriorRefundOrCredit({ store, orderId, payment, itemKey, itemLabel, ticketId, kind }) {
  if (kind === "refund") {
    const localRefunds = store.findPendingRefundsByOrder(orderId);
    const matchingLocal = localRefunds.find(
      (r) =>
        (r.ticket_id && r.ticket_id === ticketId) ||
        (itemKey && itemKey !== "order_item" && String(r.reason ?? "").toLowerCase().includes(itemKey.replace(/_/g, " "))) ||
        (itemLabel && itemLabel.length >= 3 && String(r.reason ?? "").toLowerCase().includes(itemLabel.toLowerCase())) ||
        r.refund_key === `refund:${orderId}:${itemKey}`
    );
    if (matchingLocal) return { duplicate: true, source: "local_refund", record: matchingLocal };
    const remoteList = Array.isArray(payment?.raw?.refunds) ? payment.raw.refunds : [];
    if (remoteList.some((r) => entryMatchesItem(r, itemKey, itemLabel, ticketId))) {
      return { duplicate: true, source: "payments_refunds" };
    }
  } else {
    const localCredit = store.getIssuedCredit(`credit:${orderId}:${itemKey}`);
    if (localCredit) return { duplicate: true, source: "local_credit", record: localCredit };
    const localCredits = store.findIssuedCreditsByOrder(orderId);
    const matchingLocal = localCredits.find(
      (c) =>
        (c.ticket_id && c.ticket_id === ticketId) ||
        (itemKey && itemKey !== "order_item" && c.item_key === itemKey)
    );
    if (matchingLocal) return { duplicate: true, source: "local_credit", record: matchingLocal };
    const remoteList = Array.isArray(payment?.raw?.credits) ? payment.raw.credits : [];
    if (remoteList.some((c) => entryMatchesItem(c, itemKey, itemLabel, ticketId))) {
      return { duplicate: true, source: "payments_credits" };
    }
  }
  return { duplicate: false, source: null };
}
