import { ESCALATION_CHANNEL, MAX_REPLY_LENGTH, REPLY_SIGNOFF, TICKET_STATUSES } from "./config.js";
import { redactSecrets, truncateText } from "./redact.js";
import { stripChannelPrefix } from "./normalize.js";
import { deriveFacts } from "./tools.js";

/**
 * Formats a short, warm customer reply signed 'The Larkspur Pantry team' (BR-8)
 * with secret redaction enforced (SEC-2).
 */
export function formatCustomerReply(body) {
  let clean = redactSecrets(String(body ?? "")).trim();
  if (!clean) {
    clean = "Thank you for getting in touch with us. Our team is looking into this for you.";
  }
  const hasSignoff = clean.toLowerCase().endsWith(REPLY_SIGNOFF.toLowerCase());
  const full = hasSignoff ? clean : `${clean}\n\n${REPLY_SIGNOFF}`;
  if (full.length <= MAX_REPLY_LENGTH) return full;
  const suffix = `\n\n${REPLY_SIGNOFF}`;
  const trimmedBody = clean.slice(0, Math.max(0, MAX_REPLY_LENGTH - suffix.length - 3)).trimEnd() + "...";
  return `${trimmedBody}${suffix}`;
}

export async function sendCustomerReply(world, ticket, body, { factKey = "default", extraFacts = [] } = {}) {
  if (!ticket || ticket.merged_into) {
    return { sent: false, skipped: true, reason: "ticket_merged" };
  }
  const text = formatCustomerReply(body);
  const facts = deriveFacts("reply", ticket.id, factKey, ...extraFacts);
  const result = await world.helpdeskReply(ticket.id, text, facts);
  return { sent: true, text, result };
}

export async function setTicketStatus(world, ticket, targetStatus, { factKey = null } = {}) {
  const normalized = String(targetStatus ?? "").trim().toLowerCase();
  if (!TICKET_STATUSES.has(normalized)) {
    throw new Error(`Invalid ticket status: ${targetStatus}`);
  }
  if (!ticket || ticket.status === normalized) {
    return { updated: false, skipped: true, status: normalized };
  }
  const facts = deriveFacts("status", ticket.id, normalized, ...(factKey ? [factKey] : []));
  const result = await world.helpdeskSetStatus(ticket.id, normalized, facts);
  ticket.status = normalized;
  return { updated: true, status: normalized, result };
}

export async function postTeamEscalation(world, channel, text, { factKey = "escalation", extraFacts = [] } = {}) {
  const safeChannel = stripChannelPrefix(channel || ESCALATION_CHANNEL) || ESCALATION_CHANNEL;
  const safeText = truncateText(text, MAX_REPLY_LENGTH);
  const facts = deriveFacts("teamchat", safeChannel, factKey, ...extraFacts);
  try {
    const result = await world.teamchatPost(safeChannel, safeText, facts);
    return { posted: true, channel: safeChannel, result };
  } catch (err) {
    if (err?.code === "channel_unknown" && safeChannel !== "general") {
      const fallbackFacts = deriveFacts("teamchat", "general", factKey, ...extraFacts);
      const result = await world.teamchatPost("general", safeText, fallbackFacts);
      return { posted: true, channel: "general", result };
    }
    throw err;
  }
}
