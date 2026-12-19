function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

export function unwrapRecord(raw, key) {
  if (!isPlainObject(raw)) return {};
  const nested = key && isPlainObject(raw[key]) ? raw[key] : null;
  if (!nested) return { ...raw };
  const merged = { ...nested };
  for (const [k, v] of Object.entries(raw)) {
    if (k === key) continue;
    if (typeof v === "string") {
      if (v.trim().length > 0) merged[k] = v;
      else if (merged[k] === undefined) merged[k] = v;
    } else if (v !== undefined && v !== null) {
      merged[k] = v;
    }
  }
  return merged;
}

export function pickText(record, keys) {
  if (!isPlainObject(record)) return "";
  for (const k of keys) {
    const val = nonEmptyString(record[k]);
    if (val) return val;
  }
  return "";
}

export function pickMinorAmount(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string") {
    const cleaned = value.trim();
    if (/^-?\d+$/.test(cleaned)) {
      const parsed = Number.parseInt(cleaned, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function pickCustomer(record) {
  if (!isPlainObject(record)) return "";
  const direct = pickText(record, ["customer", "customer_id", "customerId", "account_id", "accountId"]);
  if (direct) return direct;
  if (isPlainObject(record.customer)) {
    return pickText(record.customer, ["id", "customer_id", "customerId"]);
  }
  return "";
}

export function pickArray(raw, candidateKeys = []) {
  if (Array.isArray(raw)) return raw;
  if (!isPlainObject(raw)) return [];
  for (const k of candidateKeys) {
    if (Array.isArray(raw[k])) return raw[k];
  }
  const values = Object.values(raw);
  if (values.length === 1 && Array.isArray(values[0])) return values[0];
  return [];
}

export function stripChannelPrefix(channel) {
  return String(channel ?? "").trim().replace(/^#+/, "");
}

export function normalizeTicket(raw, fallbackId = "") {
  const rec = unwrapRecord(raw, "ticket");
  const text = pickText(rec, ["text", "body", "message", "content", "description"]);
  const subject = pickText(rec, ["subject", "title"]);
  const attachments = Array.isArray(rec.attachments) ? rec.attachments : [];
  const photos = Array.isArray(rec.photos) ? rec.photos : [];
  const hasPhoto = Boolean(
    rec.has_photo === true ||
    rec.hasPhoto === true ||
    rec.photo === true ||
    nonEmptyString(rec.photo_url) ||
    nonEmptyString(rec.photoUrl) ||
    nonEmptyString(rec.photo) ||
    photos.length > 0 ||
    attachments.some((a) => {
      if (typeof a === "string") return /image|photo|\.(png|jpe?g|webp|gif|heic)/i.test(a);
      if (isPlainObject(a)) {
        const mime = pickText(a, ["content_type", "mime_type", "type"]);
        const name = pickText(a, ["name", "filename", "url"]);
        return /^image\//i.test(mime) || /\.(png|jpe?g|webp|gif|heic)/i.test(name);
      }
      return false;
    })
  );
  return {
    id: pickText(rec, ["ticket_id", "ticketId", "id"]) || fallbackId,
    customer: pickCustomer(rec),
    order_id: pickText(rec, ["order_id", "orderId"]),
    subscription_id: pickText(rec, ["subscription_id", "subscriptionId"]),
    channel: pickText(rec, ["channel"]),
    subject,
    text,
    status: pickText(rec, ["status"]).toLowerCase(),
    reply_count: pickMinorAmount(rec.reply_count ?? rec.replyCount ?? rec.replies_count) ?? 0,
    merged_into: pickText(rec, ["merged_into", "mergedInto", "merged_into_ticket_id"]) || null,
    created_at: pickText(rec, ["created_at", "createdAt", "timestamp"]) || null,
    has_photo: hasPhoto,
    raw: rec,
  };
}

export function normalizeOrder(raw, fallbackId = "") {
  const rec = unwrapRecord(raw, "order");
  return {
    id: pickText(rec, ["order_id", "orderId", "id"]) || fallbackId,
    customer: pickCustomer(rec),
    subscription_id: pickText(rec, ["subscription_id", "subscriptionId"]),
    total: pickMinorAmount(rec.total ?? rec.amount ?? rec.total_minor),
    delivered_at: pickText(rec, ["delivered_at", "deliveredAt"]),
    delivery_day: pickText(rec, ["delivery_day", "deliveryDay"]).toLowerCase(),
    tz: pickText(rec, ["tz", "timezone", "time_zone"]),
    final_sale: Boolean(rec.final_sale ?? rec.finalSale),
    gift_card: Boolean(rec.gift_card ?? rec.giftCard),
    address: pickText(rec, ["address", "delivery_address", "deliveryAddress"]),
    items: Array.isArray(rec.items) ? rec.items : Array.isArray(rec.meals) ? rec.meals : [],
    raw: rec,
  };
}

export function normalizeSubscription(raw, fallbackId = "") {
  const rec = unwrapRecord(raw, "subscription");
  const allergensRaw = Array.isArray(rec.allergens)
    ? rec.allergens
    : Array.isArray(rec.declared_allergens)
      ? rec.declared_allergens
      : [];
  const allergens = allergensRaw
    .map((a) => String(a ?? "").trim().toLowerCase())
    .filter(Boolean);
  return {
    id: pickText(rec, ["subscription_id", "subscriptionId", "id"]) || fallbackId,
    customer: pickCustomer(rec),
    status: pickText(rec, ["status"]).toLowerCase(),
    delivery_day: pickText(rec, ["delivery_day", "deliveryDay"]).toLowerCase(),
    allergens,
    meals: Array.isArray(rec.meals) ? rec.meals : [],
    raw: rec,
  };
}

export function normalizePayment(raw, fallbackOrderId = "") {
  const rec = unwrapRecord(raw, "payment");
  const paid = pickMinorAmount(rec.paid) ?? 0;
  const refunded = pickMinorAmount(rec.refunded) ?? 0;
  const credited = pickMinorAmount(rec.credited) ?? 0;
  const remaining = pickMinorAmount(rec.remaining) ?? Math.max(0, paid - refunded - credited);
  return {
    order_id: pickText(rec, ["order_id", "orderId"]) || fallbackOrderId,
    paid,
    refunded,
    credited,
    remaining,
    raw: rec,
  };
}
