# #3 Implement refunds, spoiled-item credits, office approvals, settlements, and safety escalations

- State: closed (by the commit with the trailer "Issue: #3" that changes this line)
- Order: larkspur-order-1
- Run: 01a28e89-e888-718c-aa2a-b73f134764f4
- Remote: https://github.com/DanielBasaznew/prd_03f62f7c05ddd0901d7c/issues/3
- Requirements: FR-10, FR-11, FR-12, FR-13, FR-14, FR-16, BR-5, BR-6, BR-7, BR-9, BR-11, BR-12, BR-13, NFR-1, SEC-3
- Acceptance criteria: AC-8, AC-9, AC-10, AC-11, AC-12, AC-13, AC-14, AC-18, AC-19
- Opened: 2026-12-19T13:50:01.867Z

Build WF-3 (missing-item refunds and refund.settled), WF-4 (spoiled-item photo-verified store credits), WF-5 (#office-orders approvals and approval.decided), and financial/safety escalation guards.

Implement:
- Office-account approval gate (customer_id starting with office-): block all direct order, subscription, and payment mutations; call teamchat_request_approval in #office-orders with subject (ticket_id or order_id), amount in integer minor units (0 for non-monetary changes), reason, and deterministic idempotency key; persist pending_approvals entry, reply that approval is pending signed 'The Larkspur Pantry team', set ticket pending, and return deferred.
- approval.decided handler ({approval_id, subject, amount, decision, by}): verify status via teamchat_get_approval if needed, deduplicate re-deliveries, re-check preconditions (cutoffs, allergens, photo, remaining balance, final_sale/gift_card) before executing the queued action once if approved, or send a warm rejection reply with zero mutations and close/solve if rejected.
- Missing-item refund flow: enforce integer minor units, check prior refunds/credits via payments_get, ensure 0 < meal_price <= payments_get.remaining (never triggering exceeds_remaining); escalate via teamchat_post if exceeding remaining. Call payments_refund with deterministic idempotency key, record pending_refunds, reply warmly signed 'The Larkspur Pantry team', and set ticket pending.
- refund.settled handler ({refund_id, order_id, amount, status}): record settlement once, send customer confirmation at most once, and solve/close the ticket without repeating on re-delivery under same or new request_id.
- Spoiled-item store-credit flow: require photo evidence before moving money. Without a photo, call no payment tool, ask warmly for a photo signed 'The Larkspur Pantry team', and set ticket pending. With a photo and no prior credit for the item, call payments_issue_credit (never cash) for the meal's price in minor units with reason and deterministic idempotency key, reply warmly, and set ticket solved.
- Conservative hold and escalation rules: do not auto-refund or credit final_sale orders and do not card-refund gift_card orders (escalate via teamchat_post, set pending). Escalate food-safety/allergic-reaction reports, chargeback/legal threats, and unsolicited goodwill-voucher or cash-payout requests via teamchat_post with zero money moved and a short warm acknowledgment.
- Automated tests covering missing-item refund success and exceeds_remaining escalation, spoiled-item with/without photo, office- approval request/deferred response, approval.decided approved/rejected/re-delivered, refund.settled idempotency, final_sale/gift_card holds, and food-safety/chargeback/goodwill escalations.
