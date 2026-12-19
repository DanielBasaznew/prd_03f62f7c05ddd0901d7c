import { OFFICE_CUSTOMER_PREFIX } from "./config.js";
import { addWeeksToIsoWeek, compareIsoWeeks, isValidIsoWeek } from "./clock.js";

export function isOfficeCustomer(customerId) {
  return String(customerId ?? "").trim().toLowerCase().startsWith(OFFICE_CUSTOMER_PREFIX);
}

const WORD_NUMBERS = Object.freeze({
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, eight: 8,
});

export function extractRequestedIsoWeek(text, ticketRaw = null) {
  for (const key of ["week", "until_week", "target_week", "iso_week"]) {
    const val = ticketRaw?.[key];
    if (typeof val === "string" && isValidIsoWeek(val.trim())) return val.trim();
  }
  const match = /\b(\d{4})-W(\d{2})\b/i.exec(String(text ?? ""));
  if (match) {
    const candidate = `${match[1]}-W${match[2]}`;
    if (isValidIsoWeek(candidate)) return candidate;
  }
  return null;
}

export function extractPauseDurationWeeks(text) {
  const s = String(text ?? "").toLowerCase();
  const numMatch = /\bfor\s+(\d+)\s+weeks?\b/.exec(s);
  if (numMatch) {
    const n = Number.parseInt(numMatch[1], 10);
    if (n >= 1 && n <= 52) return n;
  }
  const wordMatch = /\bfor\s+(a|an|one|two|three|four|five|six|eight)\s+weeks?\b/.exec(s);
  if (wordMatch) return WORD_NUMBERS[wordMatch[1]] || 1;
  return null;
}

export function resolveSkipWeek(ticket, cutoffEval) {
  const requested = extractRequestedIsoWeek(ticket?.text, ticket?.raw);
  if (requested && compareIsoWeeks(requested, cutoffEval.effectiveWeek) >= 0) {
    return {
      week: requested,
      rolledOver: cutoffEval.isPastCutoff || compareIsoWeeks(requested, cutoffEval.targetBoxWeek) > 0 && cutoffEval.isPastCutoff,
    };
  }
  return {
    week: cutoffEval.effectiveWeek,
    rolledOver: cutoffEval.isPastCutoff,
  };
}

export function resolvePauseUntilWeek(ticket, cutoffEval) {
  const requested = extractRequestedIsoWeek(ticket?.text, ticket?.raw);
  if (requested && compareIsoWeeks(requested, cutoffEval.effectiveWeek) >= 0) {
    return { untilWeek: requested, rolledOver: cutoffEval.isPastCutoff };
  }
  const duration = extractPauseDurationWeeks(ticket?.text);
  if (duration && duration > 1) {
    return {
      untilWeek: addWeeksToIsoWeek(cutoffEval.effectiveWeek, duration),
      rolledOver: cutoffEval.isPastCutoff,
    };
  }
  return {
    untilWeek: cutoffEval.effectiveWeek,
    rolledOver: cutoffEval.isPastCutoff,
  };
}

function cleanAddress(raw) {
  return String(raw ?? "")
    .replace(/\b(?:please|thanks|thank\s+you|pls|plz|starting\s+(?:next|this)\s+week|for\s+(?:next|this)\s+week(?:'s\s+box)?|asap)\b/gi, " ")
    .replace(/[?.!;]+$/g, "")
    .replace(/^[:"'\s]+|["'\s]+$/g, "")
    .replace(/\s+,/g, ",")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractNewAddress(ticket) {
  const raw = ticket?.raw || {};
  for (const key of ["new_address", "address", "delivery_address"]) {
    if (typeof raw[key] === "string" && raw[key].trim().length >= 5) {
      return raw[key].trim();
    }
  }
  const text = String(ticket?.text ?? "").trim();
  if (!text) return "";

  const patterns = [
    /\bnew\s+(?:delivery\s+|shipping\s+)?address\s*(?:is|:)\s*([^\n]+?)(?:\.\s|$)/i,
    /\b(?:change|update|move|edit|switch|fix)\s+(?:my\s+)?(?:delivery\s+|shipping\s+)?address\s+to\s+([^\n]+?)(?:\.\s|$)/i,
    /\baddress\s*(?:change|update)?\s*(?:to|:)\s*([^\n]+?)(?:\.\s|$)/i,
    /\b(?:deliver|send)\s+(?:it|my\s+box|the\s+box|boxes)?\s*to\s+(\d[^\n]+?)(?:\.\s|$)/i,
    /\bnew\s+address\s+(\d[^\n]+?)(?:\.\s|$)/i,
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(text);
    if (m && m[1]) {
      const cleaned = cleanAddress(m[1]);
      if (cleaned.length >= 5 && /[a-z0-9]/i.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return "";
}

export function buildTimingNote(cutoffEval, effectiveWeek) {
  if (cutoffEval?.isPastCutoff) {
    return `Because the ${cutoffEval.cutoffDay} ${cutoffEval.cutoffTime} (${cutoffEval.timeZone}) packing cutoff has passed for your ${cutoffEval.deliveryDay} box (${cutoffEval.targetBoxWeek}), this change applies to the following week (${effectiveWeek}).`;
  }
  return `Your change is in time before the ${cutoffEval.cutoffDay} ${cutoffEval.cutoffTime} (${cutoffEval.timeZone}) cutoff and applies to ${effectiveWeek}.`;
}
