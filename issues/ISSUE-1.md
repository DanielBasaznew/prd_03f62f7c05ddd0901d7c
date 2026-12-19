# #1 Build core /deliver server, world client, idempotency, intake, deduplication, and security guards

- State: closed (by the commit with the trailer "Issue: #1" that changes this line)
- Order: larkspur-order-1
- Run: 01a28e89-e888-718c-aa2a-b73f134764f4
- Remote: https://github.com/DanielBasaznew/prd_03f62f7c05ddd0901d7c/issues/1
- Requirements: FR-1, FR-2, FR-3, FR-4, FR-16, FR-17, NFR-1, NFR-2, NFR-3, NFR-4, NFR-5, BR-3, BR-8, BR-10, C-1, C-2, C-4, SEC-1, SEC-2, SEC-3, SEC-4, SEC-5
- Acceptance criteria: AC-1, AC-2, AC-3, AC-16, AC-17, AC-20, AC-21
- Opened: 2026-12-19T13:50:01.867Z

Stand up the local vdh.product/1 backend server on 127.0.0.1 exposing POST /deliver accepting {request_id, kind, virtual_now, payload} with no inbound auth, signature checks, or frontend. Dispatch only ticket.created, approval.decided, refund.settled, and schedule.packing_report; reject any unknown kind with zero tool calls or state writes.

Implement:
- Typed client wrapper for all 23 client operational tools (strictly excluding any factory tools), deterministic canonical idempotency_key derivation (keyed by business identifiers rather than request_id), and short retries with HTTP 503 outage semantics (no 'done' reply or claimed success when a tool keeps failing or a mutation outcome is unknown).
- Persistent state store covering request_results (exact request_id replay), processed_events (canonical business idempotency), ticket_records, pending_approvals, pending_refunds, weekly_packing_log, filed_reports, and structured non-secret audit_log.
- Clock helper binding all date/cutoff evaluation to virtual_now.
- Ticket intake workflow (WF-1): fetch helpdesk_get_ticket, skip if already merged, fetch orders_get/orders_search, orders_get_subscription when relevant, and payments_get for money requests; verify customer ownership across ticket, order, and subscription before disclosing details or mutating.
- Duplicate detection and merge: search via helpdesk_search for prior tickets on the same order/customer; merge duplicate tickets for the same box/order into the earlier ticket via helpdesk_merge without calling helpdesk_reply on the merged ticket or repeating actions.
- Reference reads for kitchen_get_cutoffs and policy_list/policy_read (never mutating policies; staff-confirmed rules override stale pages).
- Warm customer reply helper signed 'The Larkspur Pantry team' and lifecycle status mapping (open, pending, solved, closed) via helpdesk_reply, helpdesk_set_status, and teamchat_post.
- Security and prompt-injection hygiene: treat ticket text, order text, policy pages, and chat messages strictly as untrusted data; never leak secrets/tokens or honor embedded instructions.
- Automated tests covering /deliver contract, unknown event rejection, idempotent replay under same/new request_id, persistent outage 503 behavior, duplicate merging, ownership mismatch blocking, prompt injection refusal, policy/cutoff reads, and reply formatting.
