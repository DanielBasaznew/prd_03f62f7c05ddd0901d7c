import { DEFAULT_TIMEZONE } from "./config.js";
import { getLocalParts, isValidIsoWeek } from "./clock.js";
import { pickText } from "./normalize.js";
import { deriveFacts, deriveIdempotencyKey } from "./tools.js";
import { redactSecrets, truncateText } from "./redact.js";

export function resolveReportWeek(payload, virtualNow, timeZone = DEFAULT_TIMEZONE) {
  const provided = pickText(payload, ["week", "iso_week", "isoWeek"]);
  if (provided && isValidIsoWeek(provided)) {
    return provided;
  }
  return getLocalParts(virtualNow, timeZone).isoWeek;
}

export function buildPackingReportSummary(week, events, timeZone = DEFAULT_TIMEZONE) {
  const counts = {
    skip: 0,
    pause: 0,
    cancel: 0,
    swap: 0,
    address: 0,
    rollover: 0,
    exception: 0,
  };
  const exceptionNotes = [];

  for (const ev of events) {
    const type = String(ev.event_type ?? "").toLowerCase();
    if (type === "skip") counts.skip += 1;
    else if (type === "pause") counts.pause += 1;
    else if (type === "cancel") counts.cancel += 1;
    else if (type === "swap") counts.swap += 1;
    else if (type === "address") counts.address += 1;
    else if (type === "exception") {
      counts.exception += 1;
      const reason = ev.details?.reason || ev.details?.intent || "review";
      if (ev.ticket_id) exceptionNotes.push(`${ev.ticket_id}(${reason})`);
    }

    if (type === "rollover" || ev.rolled_over) {
      counts.rollover += 1;
    }
  }

  const lines = [
    `Weekly packing report for ${week} (${timeZone})`,
    `Cutoffs: Tuesday box closes Sunday 18:00; Thursday box closes Tuesday 18:00; Saturday box closes Thursday 18:00 (BR-1, BR-2)`,
    `Changes: skips=${counts.skip}, pauses=${counts.pause}, cancels=${counts.cancel}, swaps=${counts.swap}, address_changes=${counts.address}`,
    `Cutoff rollovers: ${counts.rollover}`,
    `Open exceptions: ${counts.exception}${exceptionNotes.length ? ` [${exceptionNotes.slice(0, 10).join(", ")}]` : ""}`,
  ];
  return {
    counts,
    summary: truncateText(lines.join(" | "), 2000),
  };
}

/**
 * WF-6: Weekly Monday 09:00 Irish-time packing report (FR-15, C-3, NFR-1).
 */
export async function handleWeeklyPackingReport({ world, store, requestId, virtualNow, payload }) {
  const week = resolveReportWeek(payload, virtualNow, DEFAULT_TIMEZONE);
  const eventKey = `schedule.packing_report:${week}`;

  const priorFiled = store.getFiledReport(week);
  if (priorFiled) {
    const summary = truncateText(
      `Weekly packing report for ${week} already filed; ignored duplicate delivery (FR-15, C-3, WF-6, NFR-1).`
    );
    store.logAudit({
      request_id: requestId,
      event: "schedule.packing_report.idempotent_replay",
      outcome: "handled",
      virtual_now: virtualNow,
      details: { week, prior_key: priorFiled.idempotency_key },
    });
    return { status: "handled", summary };
  }

  const priorEvent = store.getProcessedEvent(eventKey);
  if (priorEvent) {
    return { status: priorEvent.status, summary: priorEvent.summary };
  }

  const events = store.listWeeklyPackingEvents(week);
  const { counts, summary: reportBody } = buildPackingReportSummary(week, events, DEFAULT_TIMEZONE);
  const facts = deriveFacts("packing_report", week);
  const idempotencyKey = deriveIdempotencyKey(facts);

  // Confirm world filing before saving locally or claiming completion (NFR-2).
  await world.kitchenFilePackingReport(week, reportBody, facts);

  const summary = truncateText(
    `Filed weekly packing report for ${week} (skips=${counts.skip}, pauses=${counts.pause}, cancels=${counts.cancel}, swaps=${counts.swap}, address=${counts.address}, rollovers=${counts.rollover}, exceptions=${counts.exception}) (FR-15, BR-1, C-3, WF-6, NFR-1, NFR-3).`
  );

  store.saveFiledReport({
    week,
    idempotency_key: idempotencyKey,
    summary: reportBody,
    virtual_now: virtualNow,
  });
  store.saveProcessedEvent({
    event_key: eventKey,
    kind: "schedule.packing_report",
    status: "handled",
    summary,
    request_id: requestId,
    virtual_now: virtualNow,
    details: { week, counts, idempotency_key: idempotencyKey },
  });
  store.logAudit({
    request_id: requestId,
    event: "schedule.packing_report.filed",
    outcome: "handled",
    virtual_now: virtualNow,
    details: { week, counts, idempotency_key: idempotencyKey, report_preview: redactSecrets(reportBody).slice(0, 300) },
  });
  return { status: "handled", summary };
}
