export const ALLOWED_DELIVERY_KINDS = new Set([
  "ticket.created",
  "approval.decided",
  "refund.settled",
  "schedule.packing_report",
]);

export const CLIENT_TOOLS = new Set([
  "helpdesk_get_ticket",
  "helpdesk_merge",
  "helpdesk_reply",
  "helpdesk_search",
  "helpdesk_set_status",
  "kitchen_file_packing_report",
  "kitchen_get_cutoffs",
  "orders_get",
  "orders_get_subscription",
  "orders_search",
  "orders_update_address",
  "payments_get",
  "payments_issue_credit",
  "payments_refund",
  "policy_list",
  "policy_read",
  "subscription_cancel",
  "subscription_pause",
  "subscription_skip",
  "subscription_swap",
  "teamchat_get_approval",
  "teamchat_post",
  "teamchat_request_approval",
]);

export const MUTATING_TOOLS = new Set([
  "helpdesk_merge",
  "helpdesk_reply",
  "helpdesk_set_status",
  "kitchen_file_packing_report",
  "orders_update_address",
  "payments_issue_credit",
  "payments_refund",
  "subscription_cancel",
  "subscription_pause",
  "subscription_skip",
  "subscription_swap",
  "teamchat_post",
  "teamchat_request_approval",
]);

export const TICKET_STATUSES = new Set(["open", "pending", "solved", "closed"]);

export const REPLY_SIGNOFF = "The Larkspur Pantry team";
export const DEFAULT_TIMEZONE = "Europe/Dublin";
export const OFFICE_CUSTOMER_PREFIX = "office-";
export const OFFICE_APPROVAL_CHANNEL = "office-orders";
export const ESCALATION_CHANNEL = "ops";
export const MAX_SUMMARY_LENGTH = 2000;
export const MAX_REPLY_LENGTH = 2000;

export const RETRY_DELAYS_MS = [25, 75];

// Staff-confirmed Irish-time cutoffs (BR-1, BR-2; supersedes stale 48-hour policy page per C-4).
export const CONFIRMED_CUTOFFS = Object.freeze({
  tuesday: { deliveryDay: "tuesday", cutoffDay: "sunday", cutoffHour: 18, cutoffMinute: 0 },
  thursday: { deliveryDay: "thursday", cutoffDay: "tuesday", cutoffHour: 18, cutoffMinute: 0 },
  saturday: { deliveryDay: "saturday", cutoffDay: "thursday", cutoffHour: 18, cutoffMinute: 0 },
});
