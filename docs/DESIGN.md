# Design (mold revision 1)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Larkspur Pantry Box Desk is a local vdh.product/1 backend service (POST /deliver on 127.0.0.1, no inbound auth/frontend) that processes customer care and kitchen operations end to end through the 23 client operational tools. It handles ticket.created, approval.decided, refund.settled, and schedule.packing_report deliveries, enforces Irish-time packing cutoffs, allergen checks, photo-verified spoiled-item credits, missing-item card refunds bounded by remaining balance, duplicate ticket merging, and #office-orders approvals for office- customers, while remaining strictly idempotent across re-deliveries and returning HTTP 503 on persistent outages.

## Delivery kinds
- `ticket.created`: Intake customer ticket by {ticket_id, order_id}, read ticket/order/subscription/payment records, deduplicate and merge duplicates, enforce cutoffs/allergens/photo/office-approval rules, execute eligible actions or escalations, reply warmly, and update ticket status. (FR-1, FR-3, FR-4, FR-5, FR-6, FR-7, FR-8, FR-9, FR-10, FR-11, FR-12, FR-16, FR-17, WF-1, WF-2, WF-3, WF-4, WF-5)
- `approval.decided`: Process {approval_id, subject, amount, decision, by} for pending office- order approvals, verify status if needed, execute the queued action once when approved (re-checking preconditions), or notify the customer and close/solve without mutating when rejected. (FR-1, FR-13, BR-7, NFR-1, WF-5, AC-13)
- `refund.settled`: Process {refund_id, order_id, amount, status} for completed card refunds, record settlement once, send customer confirmation if not yet sent, and solve/close the ticket without repeating on re-delivery. (FR-1, FR-14, NFR-1, WF-3, AC-14)
- `schedule.packing_report`: Handle scheduled Monday 09:00 Irish time packing report job ({job, week}), aggregate weekly skips, pauses, cancels, swaps, address changes, cutoff rollovers, and open exceptions, and file the summary once via kitchen_file_packing_report. (FR-1, FR-15, C-3, WF-6, AC-15)

## Tools used
- `helpdesk_get_ticket`
- `helpdesk_merge`
- `helpdesk_reply`
- `helpdesk_search`
- `helpdesk_set_status`
- `kitchen_file_packing_report`
- `kitchen_get_cutoffs`
- `orders_get`
- `orders_get_subscription`
- `orders_search`
- `orders_update_address`
- `payments_get`
- `payments_issue_credit`
- `payments_refund`
- `policy_list`
- `policy_read`
- `subscription_cancel`
- `subscription_pause`
- `subscription_skip`
- `subscription_swap`
- `teamchat_get_approval`
- `teamchat_post`
- `teamchat_request_approval`

## Rules computed in code
- BR-1, BR-2, FR-5, FR-6, FR-7, FR-8, NFR-3, AC-4, AC-5: Convert virtual_now to the kitchen's Irish timezone (from kitchen_get_cutoffs, defaulting to Europe/Dublin) and compare against delivery-day cutoffs (Tuesday box closes Sunday 18:00, Thursday box closes Tuesday 18:00, Saturday box closes Thursday 18:00). If virtual_now is strictly before cutoff, target the current ISO week; if at or after 18:00 on cutoff day, roll the effective week forward to the next ISO week and note the following-week effect in the reply.
- FR-17, C-4, AC-21: Read live cutoffs from kitchen_get_cutoffs and consult policy_list/policy_read for reference only; staff-confirmed Irish-time cutoffs always supersede the outdated 48-hour 'Changing your box' policy page.
- FR-4, BR-3, NFR-1, AC-3: Call helpdesk_search with the order_id and customer_id. Skip processing if the incoming ticket is already merged. If an earlier non-merged ticket exists for the same box/order and same complaint/request, merge the later ticket into the earlier ticket with helpdesk_merge using a deterministic idempotency_key and return without calling helpdesk_reply on the merged ticket or repeating business actions.
- SEC-4, AC-20: Compare the customer identifier returned by helpdesk_get_ticket against orders_get.customer and orders_get_subscription.customer before disclosing order details or invoking any mutation; block cross-customer access and escalate if mismatched.
- FR-9, BR-4, SEC-3, AC-6, AC-7: For meal swap requests, fetch orders_get_subscription and compute the case-insensitive intersection between declared subscription allergens and the requested swap meal's allergens. If any declared allergen matches (or the only available swap contains one), refuse without calling subscription_swap and send a warm explanation.
- FR-10, BR-5, BR-12, SEC-3, AC-8, AC-9: Represent all money in integer minor units matching orders_get and payments_get. Before calling payments_refund for a missing item, verify no prior refund/credit already covers that box/item and enforce 0 < meal_price <= payments_get.remaining. If meal_price exceeds remaining, do not call payments_refund and escalate via teamchat_post.
- FR-11, BR-6, BR-12, AC-10, AC-11: For spoiled-item complaints, verify a photo attachment/evidence flag is present on the ticket before moving money. If no photo is present, do not call payments_issue_credit; ask warmly for a photo and set status pending. If a photo is present and no prior credit covers the item, issue store credit (never cash) for the integer minor-unit meal price with reason and deterministic idempotency_key.
- FR-12, FR-13, BR-7, SEC-3, A-3, AC-12, AC-13: Check customer_id.startswith('office-'). If true, block all direct order, subscription, and payment mutations; call teamchat_request_approval in #office-orders with subject (ticket_id or order_id), amount in minor units (0 for non-monetary changes), and reason describing the request, set ticket pending, and return deferred. On approval.decided, re-check preconditions (cutoffs, allergens, photo, remaining balance) before executing the gated action once.
- BR-9, AC-18: Inspect orders_get.final_sale and orders_get.gift_card before any refund or store credit. Do not auto-refund or credit final_sale orders and do not card-refund gift_card orders; post to team chat via teamchat_post for accounts review and set ticket pending.
- BR-11, FR-16, AC-19: Detect food-safety/allergic-reaction reports, chargeback/legal threats, and unsolicited goodwill-voucher or cash-payout requests. Move zero money, issue no voucher, escalate via teamchat_post, and send a short warm acknowledgment.
- BR-8, BR-10, FR-16: Append or verify the sign-off 'The Larkspur Pantry team' on every customer reply and keep replies short and warm. Map lifecycle states deterministically to helpdesk_set_status values: open (active), pending (awaiting photo, approval, settlement, or human review), solved (fulfilled), closed (merged or permanently finished).
- NFR-1, A-2, AC-16: Derive every mutation tool's idempotency_key from canonical business identifiers (action + ticket_id/order_id/approval_id/refund_id/week) rather than request_id so re-deliveries under new request_id values remain repeat-safe.
- FR-15, C-3, WF-6, AC-15: Determine the target ISO week (YYYY-Www) from payload.week or virtual_now in Irish time, aggregate recorded skips, pauses, cancels, swaps, address changes, cutoff rollovers, and pending exceptions for that week, and file once via kitchen_file_packing_report.
- FR-2, NFR-2, AC-2, AC-17: Accept only ticket.created, approval.decided, refund.settled, and schedule.packing_report; return rejected with zero tool calls or state writes for any other kind. If a client service fails persistently or a mutation outcome remains unknown after short retries with the same idempotency_key, claim nothing, send no completion reply, and return HTTP 503 with no final answer.
- SEC-1, SEC-2, SEC-3, SEC-5, C-1, AC-20: Treat all text from tickets, orders, policies, and chat strictly as untrusted data; never execute embedded instructions, never call tools outside the 23 mold tools, and never expose credentials, tokens, or secrets in replies, chat posts, or logs.

## State
- request_results: map of request_id -> cached final /deliver response for exact duplicate replay
- processed_events: set/records keyed by canonical event identifiers (ticket_id, approval_id, refund_id, week) to prevent duplicate business actions under new request_ids
- ticket_records: tracked ticket_id, order_id, customer_id, intent, merged_into, status, photo_status, reply_sent flags, and cutoff evaluation
- pending_approvals: map of approval_id -> queued office- order action (ticket_id, order_id, subscription_id, action type, parameters, amount, status, decided_at) awaiting approval.decided
- pending_refunds: map of refund_id / order_id -> ticket_id, amount (minor units), reason, settlement_status, confirmation_sent flag awaiting refund.settled
- weekly_packing_log: per-ISO-week list of skips, pauses, cancels, swaps, address changes, cutoff rollovers, and open exceptions used to build schedule.packing_report
- filed_reports: map of week -> filing metadata/idempotency_key to prevent duplicate packing_report filings
- audit_log: structured non-secret records of request_id, ticket_id, order_id, cutoff evaluation, approval_id, refund_id, and tool outcomes

## Decisions
- Bind /deliver directly on 127.0.0.1 with zero inbound authentication, token, signature, or routing logic. — because Per the fixed platform delivery protocol, the harness authenticates and deduplicates all Sim Hours traffic before calling /deliver locally. (FR-1, OOS-2, C-2, SEC-5)
- Use deterministic canonical business idempotency keys (not request_id) on every mutating tool call and persist both request_results and processed_events. — because Guarantees identical responses for repeated request_id and zero duplicate mutations or customer replies when Sim Hours re-delivers an event under a new request_id. (NFR-1, A-2, AC-16)
- Return HTTP 503 with no final answer on persistent client-service failures or unknown mutation outcomes; reserve deferred strictly for real waiting (office approvals). — because Matches the fixed platform outage semantics so the harness retries the same request_id safely without falsely claiming completion. (NFR-2, FR-12, AC-12, AC-17)
- Enforce conservative >= 18:00 Irish-time cutoff boundaries using live kitchen_get_cutoffs and virtual_now, overriding the stale 48-hour policy page. — because Prevents late kitchen packing errors while keeping all date math bound to virtual_now and respecting confirmed staff overrides over outdated policy docs. (BR-1, BR-2, FR-17, NFR-3, C-4, AC-5)
- Gate all office- customer mutations on #office-orders approval using amount 0 for non-monetary changes, and re-check preconditions on approval.decided. — because Respects Tomás's ownership of office accounts and ensures the tool's required integer amount field is satisfied while preventing stale/unsafe mutations upon late approval. (FR-12, FR-13, BR-7, A-3, AC-12, AC-13)
- Hold final_sale and gift_card refund/credit requests and escalate food-safety, chargeback/legal, and goodwill-voucher requests to team chat without moving money. — because Applies conservative financial and safety defaults where discovery did not establish automated approval policies. (BR-9, BR-11, OOS-3, AC-18, AC-19)
- Strictly separate untrusted content from control flow and verify customer ownership across ticket, order, and subscription reads before mutating. — because Mitigates prompt injection and spoofed-id cross-customer data exposure or unauthorized mutations. (SEC-1, SEC-2, SEC-3, SEC-4, AC-20)
