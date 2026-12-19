# #2 Implement Irish-time cutoffs, box/subscription changes, allergen checks, and weekly packing report

- State: closed (by the commit with the trailer "Issue: #2" that changes this line)
- Order: larkspur-order-1
- Run: 01a28e89-e888-718c-aa2a-b73f134764f4
- Remote: https://github.com/DanielBasaznew/prd_03f62f7c05ddd0901d7c/issues/2
- Requirements: FR-5, FR-6, FR-7, FR-8, FR-9, FR-15, FR-17, BR-1, BR-2, BR-4, BR-8, BR-10, BR-13, C-3, C-4, SEC-3
- Acceptance criteria: AC-4, AC-5, AC-6, AC-7, AC-15, AC-21
- Opened: 2026-12-19T13:50:01.867Z

Build WF-2 (box and subscription changes) and WF-6 (Monday 09:00 Irish-time weekly packing report) on top of the core server and state store.

Implement:
- Irish-time cutoff evaluator using live kitchen_get_cutoffs (defaulting to Europe/Dublin) and virtual_now: Tuesday boxes close Sunday 18:00, Thursday boxes close Tuesday 18:00, Saturday boxes close Thursday 18:00. Treat requests at or after exactly 18:00 on cutoff day as closed so they roll forward to the following ISO week, superseding the outdated 48-hour public policy page.
- Eligible subscription/order change handlers with deterministic idempotency keys and audit context:
  - subscription_skip using the cutoff-effective ISO week.
  - subscription_pause using the cutoff-effective until_week.
  - subscription_cancel noting when the current week's box is past cutoff.
  - orders_update_address respecting cutoff (do not alter a closed box; inform customer it applies to the following week).
  - subscription_swap after checking orders_get_subscription declared allergens (case-insensitive match); refuse unsafe swaps without calling subscription_swap when the requested or only available swap contains a declared allergen.
- Warm, concise customer replies signed 'The Larkspur Pantry team' noting following-week timing when past cutoff, and setting status solved (and logging each change/rollover into weekly_packing_log).
- schedule.packing_report handler ({job, week}): determine target ISO week from payload.week or virtual_now in Irish time, aggregate weekly skips, pauses, cancels, swaps, address changes, cutoff rollovers, and open exceptions, and file once via kitchen_file_packing_report with a deterministic idempotency key (ignoring re-deliveries for the same week).
- Automated tests covering pre-cutoff and exact/post-cutoff rollover (including stale 48-hour policy override), skip/pause/cancel/address changes, allergen-safe vs allergen-unsafe swaps, weekly packing report aggregation and idempotency.
