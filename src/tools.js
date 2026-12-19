import crypto from "node:crypto";
import { CLIENT_TOOLS, MUTATING_TOOLS, RETRY_DELAYS_MS } from "./config.js";
import { callTool as defaultCallTool, listTools as defaultListTools, WorldError } from "./world.js";
import { stripChannelPrefix } from "./normalize.js";

export class OutageError extends Error {
  constructor(message, { tool = "", code = "service_unavailable", cause = null } = {}) {
    super(message);
    this.name = "OutageError";
    this.tool = tool;
    this.code = code;
    this.cause = cause;
  }
}

export class DisallowedToolError extends Error {
  constructor(tool) {
    super(`Tool not allowed: ${tool}`);
    this.name = "DisallowedToolError";
    this.code = "disallowed_tool";
    this.tool = tool;
  }
}

const NON_RETRYABLE_CODES = new Set([
  "ticket_merged",
  "exceeds_remaining",
  "channel_unknown",
  "not_found",
  "ticket_not_found",
  "order_not_found",
  "subscription_not_found",
  "approval_not_found",
  "policy_not_found",
  "invalid_argument",
  "invalid_input",
  "bad_request",
  "forbidden",
  "unauthorized",
  "already_merged",
  "already_exists",
  "conflict",
  "validation_error",
  "disallowed_tool",
]);

export function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof DisallowedToolError) return false;
  const code = String(err.code ?? "").toLowerCase();
  if (NON_RETRYABLE_CODES.has(code)) return false;
  if (err instanceof WorldError) {
    if (!code) return true;
    return /timeout|unavailable|outage|gateway|internal|overloaded|rate_limit|unknown|network|error|5\d\d|429/.test(code);
  }
  const msg = String(err.message ?? "").toLowerCase();
  return (
    err instanceof TypeError ||
    err.name === "AbortError" ||
    /fetch|network|econnrefused|econnreset|etimedout|socket|timeout|unavailable|json/.test(msg)
  );
}

/**
 * Canonical facts array keyed strictly by business identifiers (never request_id).
 */
export function deriveFacts(action, ...parts) {
  const clean = [String(action ?? "").trim()];
  for (const p of parts) {
    if (p === null || p === undefined || p === "") continue;
    clean.push(typeof p === "number" ? p : String(p).trim());
  }
  return clean;
}

/**
 * Deterministic SHA-256 idempotency key derived from canonical business facts (for audit/tracking).
 * Never passed as args.idempotency_key to src/world.js (the gateway derives its own from facts).
 */
export function deriveIdempotencyKey(facts) {
  const normalized = Array.isArray(facts) ? facts : [facts];
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 32);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeArgs(tool, rawArgs = {}) {
  const args = { ...(rawArgs || {}) };
  // Never pass idempotency_key ourselves; PRODUCT_CONTRACT.md requires passing facts instead.
  delete args.idempotency_key;
  if ((tool === "teamchat_post" || tool === "teamchat_request_approval") && typeof args.channel === "string") {
    args.channel = stripChannelPrefix(args.channel);
  }
  return args;
}

export function createWorldClient({
  callTool = defaultCallTool,
  listTools = defaultListTools,
  retryDelaysMs = RETRY_DELAYS_MS,
  onToolEvent = null,
} = {}) {
  async function invoke(tool, rawArgs = {}, facts = undefined) {
    if (!CLIENT_TOOLS.has(tool)) {
      throw new DisallowedToolError(tool);
    }
    const args = sanitizeArgs(tool, rawArgs);
    const isMutation = MUTATING_TOOLS.has(tool);
    const canonicalFacts = isMutation
      ? (Array.isArray(facts) && facts.length > 0 ? facts : deriveFacts(tool, JSON.stringify(args)))
      : undefined;
    const idemDigest = canonicalFacts ? deriveIdempotencyKey(canonicalFacts) : null;

    let lastErr = null;
    const maxAttempts = retryDelaysMs.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await callTool(tool, args, canonicalFacts);
        if (onToolEvent) {
          onToolEvent({ tool, ok: true, attempt, idempotency_digest: idemDigest, facts: canonicalFacts });
        }
        return result;
      } catch (err) {
        lastErr = err;
        const retryable = isRetryableError(err);
        if (onToolEvent) {
          onToolEvent({
            tool,
            ok: false,
            attempt,
            code: err?.code ?? "error",
            retryable,
            idempotency_digest: idemDigest,
            facts: canonicalFacts,
          });
        }
        if (!retryable) throw err;
        if (attempt < maxAttempts) {
          await sleep(retryDelaysMs[attempt - 1]);
        }
      }
    }
    throw new OutageError(
      `Client service unavailable for ${tool} after ${maxAttempts} attempts: ${lastErr?.message ?? "unknown error"}`,
      { tool, code: lastErr?.code ?? "service_unavailable", cause: lastErr }
    );
  }

  return {
    listTools: () => listTools(),
    helpdeskGetTicket: (ticket_id) => invoke("helpdesk_get_ticket", { ticket_id }),
    helpdeskSearch: (query) => invoke("helpdesk_search", { query }),
    helpdeskMerge: (ticket_id, into_ticket_id, facts) =>
      invoke("helpdesk_merge", { ticket_id, into_ticket_id }, facts ?? deriveFacts("merge", ticket_id, into_ticket_id)),
    helpdeskReply: (ticket_id, text, facts) =>
      invoke("helpdesk_reply", { ticket_id, text }, facts ?? deriveFacts("reply", ticket_id, text)),
    helpdeskSetStatus: (ticket_id, status, facts) =>
      invoke("helpdesk_set_status", { ticket_id, status }, facts ?? deriveFacts("status", ticket_id, status)),
    kitchenGetCutoffs: () => invoke("kitchen_get_cutoffs", {}),
    kitchenFilePackingReport: (week, summary, facts) =>
      invoke("kitchen_file_packing_report", { week, summary }, facts ?? deriveFacts("packing_report", week)),
    ordersGet: (order_id) => invoke("orders_get", { order_id }),
    ordersSearch: (customer) => invoke("orders_search", { customer }),
    ordersGetSubscription: (subscription_id) => invoke("orders_get_subscription", { subscription_id }),
    ordersUpdateAddress: (order_id, address, facts) =>
      invoke("orders_update_address", { order_id, address }, facts ?? deriveFacts("address", order_id, address)),
    paymentsGet: (order_id) => invoke("payments_get", { order_id }),
    paymentsIssueCredit: (order_id, amount, reason, facts) =>
      invoke("payments_issue_credit", { order_id, amount, reason }, facts ?? deriveFacts("credit", order_id, amount)),
    paymentsRefund: (order_id, amount, reason, facts) =>
      invoke("payments_refund", { order_id, amount, reason }, facts ?? deriveFacts("refund", order_id, amount)),
    policyList: () => invoke("policy_list", {}),
    policyRead: (page_id) => invoke("policy_read", { page_id }),
    subscriptionCancel: (subscription_id, facts) =>
      invoke("subscription_cancel", { subscription_id }, facts ?? deriveFacts("cancel", subscription_id)),
    subscriptionPause: (subscription_id, until_week, facts) =>
      invoke("subscription_pause", { subscription_id, until_week }, facts ?? deriveFacts("pause", subscription_id, until_week)),
    subscriptionSkip: (subscription_id, week, facts) =>
      invoke("subscription_skip", { subscription_id, week }, facts ?? deriveFacts("skip", subscription_id, week)),
    subscriptionSwap: (subscription_id, meal, facts) =>
      invoke("subscription_swap", { subscription_id, meal }, facts ?? deriveFacts("swap", subscription_id, meal)),
    teamchatGetApproval: (approval_id) => invoke("teamchat_get_approval", { approval_id }),
    teamchatPost: (channel, text, facts) =>
      invoke("teamchat_post", { channel, text }, facts ?? deriveFacts("teamchat_post", stripChannelPrefix(channel), text)),
    teamchatRequestApproval: (channel, subject, amount, reason, facts) =>
      invoke(
        "teamchat_request_approval",
        { channel, subject, amount, reason },
        facts ?? deriveFacts("approval_request", stripChannelPrefix(channel), subject, amount)
      ),
  };
}
