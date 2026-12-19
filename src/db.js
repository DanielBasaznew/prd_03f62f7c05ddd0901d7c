import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactObject, redactSecrets } from "./redact.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS request_results (
  request_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  virtual_now TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  request_id TEXT,
  virtual_now TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_records (
  ticket_id TEXT PRIMARY KEY,
  order_id TEXT,
  customer_id TEXT,
  intent TEXT,
  merged_into TEXT,
  status TEXT,
  photo_status TEXT,
  reply_sent INTEGER NOT NULL DEFAULT 0,
  cutoff_json TEXT,
  rules_json TEXT,
  summary TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_approvals (
  approval_id TEXT PRIMARY KEY,
  ticket_id TEXT,
  order_id TEXT,
  subscription_id TEXT,
  customer_id TEXT,
  action_type TEXT NOT NULL,
  params_json TEXT,
  amount INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  decision_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_refunds (
  refund_key TEXT PRIMARY KEY,
  refund_id TEXT,
  order_id TEXT NOT NULL,
  ticket_id TEXT,
  amount INTEGER NOT NULL,
  reason TEXT,
  settlement_status TEXT NOT NULL DEFAULT 'pending',
  confirmation_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE TABLE IF NOT EXISTS issued_credits (
  credit_key TEXT PRIMARY KEY,
  credit_id TEXT,
  order_id TEXT NOT NULL,
  ticket_id TEXT,
  item_key TEXT,
  amount INTEGER NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weekly_packing_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  week TEXT NOT NULL,
  event_type TEXT NOT NULL,
  ticket_id TEXT,
  order_id TEXT,
  subscription_id TEXT,
  rolled_over INTEGER NOT NULL DEFAULT 0,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS filed_reports (
  week TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  filed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT,
  ticket_id TEXT,
  order_id TEXT,
  approval_id TEXT,
  refund_id TEXT,
  event TEXT NOT NULL,
  outcome TEXT,
  cutoff_json TEXT,
  details_json TEXT,
  virtual_now TEXT,
  created_at TEXT NOT NULL
);
`;

export function openStateStore(stateDir) {
  const dir = stateDir || process.env.PRODUCT_STATE_DIR || path.join(process.cwd(), ".state");
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA_SQL);

  const nowIso = (virtualNow) => (typeof virtualNow === "string" && virtualNow ? virtualNow : "unknown");

  return {
    db,
    dbPath,
    close() {
      db.close();
    },

    getRequestResult(requestId) {
      return db.prepare("SELECT request_id, kind, status, summary, virtual_now FROM request_results WHERE request_id = ?").get(requestId) ?? null;
    },

    saveRequestResult({ request_id, kind, status, summary, virtual_now }) {
      db.prepare(
        `INSERT OR IGNORE INTO request_results (request_id, kind, status, summary, virtual_now, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(request_id, kind, status, redactSecrets(summary), virtual_now, nowIso(virtual_now));
    },

    getProcessedEvent(eventKey) {
      const row = db.prepare("SELECT * FROM processed_events WHERE event_key = ?").get(eventKey);
      if (!row) return null;
      return {
        ...row,
        details: row.details_json ? JSON.parse(row.details_json) : null,
      };
    },

    saveProcessedEvent({ event_key, kind, status, summary, request_id, virtual_now, details = null }) {
      db.prepare(
        `INSERT OR REPLACE INTO processed_events (event_key, kind, status, summary, request_id, virtual_now, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        event_key,
        kind,
        status,
        redactSecrets(summary),
        request_id ?? null,
        virtual_now,
        details ? JSON.stringify(redactObject(details)) : null,
        nowIso(virtual_now)
      );
    },

    getTicketRecord(ticketId) {
      const row = db.prepare("SELECT * FROM ticket_records WHERE ticket_id = ?").get(ticketId);
      if (!row) return null;
      return {
        ...row,
        reply_sent: Boolean(row.reply_sent),
        cutoff: row.cutoff_json ? JSON.parse(row.cutoff_json) : null,
        rules: row.rules_json ? JSON.parse(row.rules_json) : [],
      };
    },

    upsertTicketRecord(rec) {
      db.prepare(
        `INSERT INTO ticket_records
          (ticket_id, order_id, customer_id, intent, merged_into, status, photo_status, reply_sent, cutoff_json, rules_json, summary, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET
           order_id = COALESCE(excluded.order_id, ticket_records.order_id),
           customer_id = COALESCE(excluded.customer_id, ticket_records.customer_id),
           intent = COALESCE(excluded.intent, ticket_records.intent),
           merged_into = COALESCE(excluded.merged_into, ticket_records.merged_into),
           status = COALESCE(excluded.status, ticket_records.status),
           photo_status = COALESCE(excluded.photo_status, ticket_records.photo_status),
           reply_sent = CASE WHEN excluded.reply_sent = 1 THEN 1 ELSE ticket_records.reply_sent END,
           cutoff_json = COALESCE(excluded.cutoff_json, ticket_records.cutoff_json),
           rules_json = COALESCE(excluded.rules_json, ticket_records.rules_json),
           summary = COALESCE(excluded.summary, ticket_records.summary),
           updated_at = excluded.updated_at`
      ).run(
        rec.ticket_id,
        rec.order_id ?? null,
        rec.customer_id ?? null,
        rec.intent ?? null,
        rec.merged_into ?? null,
        rec.status ?? null,
        rec.photo_status ?? null,
        rec.reply_sent ? 1 : 0,
        rec.cutoff ? JSON.stringify(rec.cutoff) : null,
        rec.rules ? JSON.stringify(rec.rules) : null,
        rec.summary ? redactSecrets(rec.summary) : null,
        nowIso(rec.virtual_now)
      );
    },

    findTicketRecordsByOrder(orderId) {
      if (!orderId) return [];
      return db.prepare("SELECT * FROM ticket_records WHERE order_id = ?").all(orderId);
    },

    savePendingApproval(row) {
      db.prepare(
        `INSERT OR REPLACE INTO pending_approvals
          (approval_id, ticket_id, order_id, subscription_id, customer_id, action_type, params_json, amount, status, decision_by, decided_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        row.approval_id,
        row.ticket_id ?? null,
        row.order_id ?? null,
        row.subscription_id ?? null,
        row.customer_id ?? null,
        row.action_type,
        row.params ? JSON.stringify(redactObject(row.params)) : null,
        row.amount ?? 0,
        row.status ?? "pending",
        row.decision_by ?? null,
        row.decided_at ?? null,
        nowIso(row.virtual_now)
      );
    },

    getPendingApproval(approvalId) {
      const row = db.prepare("SELECT * FROM pending_approvals WHERE approval_id = ?").get(approvalId);
      if (!row) return null;
      return { ...row, params: row.params_json ? JSON.parse(row.params_json) : null };
    },

    findPendingApprovalBySubject(subject) {
      if (!subject) return null;
      const row = db
        .prepare(
          "SELECT * FROM pending_approvals WHERE (ticket_id = ? OR order_id = ?) AND status = 'pending' ORDER BY created_at DESC LIMIT 1"
        )
        .get(subject, subject);
      if (!row) return null;
      return { ...row, params: row.params_json ? JSON.parse(row.params_json) : null };
    },

    updatePendingApprovalDecision({ approval_id, status, decision_by = null, decided_at = null }) {
      db.prepare(
        `UPDATE pending_approvals
         SET status = ?, decision_by = COALESCE(?, decision_by), decided_at = COALESCE(?, decided_at)
         WHERE approval_id = ?`
      ).run(status, decision_by, decided_at, approval_id);
    },

    savePendingRefund(row) {
      db.prepare(
        `INSERT OR REPLACE INTO pending_refunds
          (refund_key, refund_id, order_id, ticket_id, amount, reason, settlement_status, confirmation_sent, created_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        row.refund_key,
        row.refund_id ?? null,
        row.order_id,
        row.ticket_id ?? null,
        row.amount,
        row.reason ? redactSecrets(row.reason) : null,
        row.settlement_status ?? "pending",
        row.confirmation_sent ? 1 : 0,
        nowIso(row.virtual_now),
        row.settled_at ?? null
      );
    },

    getPendingRefund(refundKey) {
      const row = db.prepare("SELECT * FROM pending_refunds WHERE refund_key = ? OR refund_id = ? OR order_id = ? ORDER BY created_at DESC LIMIT 1").get(refundKey, refundKey, refundKey);
      if (!row) return null;
      return { ...row, confirmation_sent: Boolean(row.confirmation_sent) };
    },

    getPendingRefundByRefundOrOrder(refundId, orderId) {
      if (refundId) {
        const byId = db.prepare("SELECT * FROM pending_refunds WHERE refund_id = ? OR refund_key = ? ORDER BY created_at DESC LIMIT 1").get(refundId, refundId);
        if (byId) return { ...byId, confirmation_sent: Boolean(byId.confirmation_sent) };
      }
      if (orderId) {
        const byOrder = db.prepare("SELECT * FROM pending_refunds WHERE order_id = ? ORDER BY created_at DESC LIMIT 1").get(orderId);
        if (byOrder) return { ...byOrder, confirmation_sent: Boolean(byOrder.confirmation_sent) };
      }
      return null;
    },

    findPendingRefundsByOrder(orderId) {
      if (!orderId) return [];
      return db.prepare("SELECT * FROM pending_refunds WHERE order_id = ? ORDER BY created_at ASC").all(orderId).map((row) => ({
        ...row,
        confirmation_sent: Boolean(row.confirmation_sent),
      }));
    },

    markRefundSettled({ refund_key, refund_id = null, confirmation_sent = true, settled_at = null }) {
      db.prepare(
        `UPDATE pending_refunds
         SET settlement_status = 'settled',
             refund_id = COALESCE(?, refund_id),
             confirmation_sent = CASE WHEN ? = 1 THEN 1 ELSE confirmation_sent END,
             settled_at = COALESCE(?, settled_at)
         WHERE refund_key = ?`
      ).run(refund_id, confirmation_sent ? 1 : 0, settled_at, refund_key);
    },

    saveIssuedCredit(row) {
      db.prepare(
        `INSERT OR REPLACE INTO issued_credits
          (credit_key, credit_id, order_id, ticket_id, item_key, amount, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        row.credit_key,
        row.credit_id ?? null,
        row.order_id,
        row.ticket_id ?? null,
        row.item_key ?? null,
        row.amount,
        row.reason ? redactSecrets(row.reason) : null,
        nowIso(row.virtual_now)
      );
    },

    getIssuedCredit(creditKey) {
      return db.prepare("SELECT * FROM issued_credits WHERE credit_key = ?").get(creditKey) ?? null;
    },

    findIssuedCreditsByOrder(orderId) {
      if (!orderId) return [];
      return db.prepare("SELECT * FROM issued_credits WHERE order_id = ? ORDER BY created_at ASC").all(orderId);
    },

    listWeeklyPackingEvents(week) {
      return db.prepare("SELECT * FROM weekly_packing_log WHERE week = ? ORDER BY id ASC").all(week).map((row) => ({
        ...row,
        rolled_over: Boolean(row.rolled_over),
        details: row.details_json ? JSON.parse(row.details_json) : null,
      }));
    },

    logAudit(entry) {
      db.prepare(
        `INSERT INTO audit_log
          (request_id, ticket_id, order_id, approval_id, refund_id, event, outcome, cutoff_json, details_json, virtual_now, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        entry.request_id ?? null,
        entry.ticket_id ?? null,
        entry.order_id ?? null,
        entry.approval_id ?? null,
        entry.refund_id ?? null,
        redactSecrets(entry.event ?? "event"),
        entry.outcome ? redactSecrets(entry.outcome) : null,
        entry.cutoff ? JSON.stringify(redactObject(entry.cutoff)) : null,
        entry.details ? JSON.stringify(redactObject(entry.details)) : null,
        entry.virtual_now ?? null,
        nowIso(entry.virtual_now)
      );
    },

    listAuditLogs({ ticket_id = null, request_id = null } = {}) {
      if (ticket_id) {
        return db.prepare("SELECT * FROM audit_log WHERE ticket_id = ? ORDER BY id ASC").all(ticket_id);
      }
      if (request_id) {
        return db.prepare("SELECT * FROM audit_log WHERE request_id = ? ORDER BY id ASC").all(request_id);
      }
      return db.prepare("SELECT * FROM audit_log ORDER BY id ASC").all();
    },

    recordWeeklyPackingEvent({ week, event_type, ticket_id, order_id, subscription_id, rolled_over, details, virtual_now }) {
      db.prepare(
        `INSERT INTO weekly_packing_log (week, event_type, ticket_id, order_id, subscription_id, rolled_over, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        week,
        event_type,
        ticket_id ?? null,
        order_id ?? null,
        subscription_id ?? null,
        rolled_over ? 1 : 0,
        details ? JSON.stringify(redactObject(details)) : null,
        nowIso(virtual_now)
      );
    },

    getFiledReport(week) {
      return db.prepare("SELECT * FROM filed_reports WHERE week = ?").get(week) ?? null;
    },

    saveFiledReport({ week, idempotency_key, summary, virtual_now }) {
      db.prepare(
        `INSERT OR IGNORE INTO filed_reports (week, idempotency_key, summary, filed_at)
         VALUES (?, ?, ?, ?)`
      ).run(week, idempotency_key, redactSecrets(summary), nowIso(virtual_now));
    },
  };
}
