import { CONFIRMED_CUTOFFS, DEFAULT_TIMEZONE } from "./config.js";

const DAY_INDEX = Object.freeze({
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
});

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export function parseVirtualNow(virtualNow) {
  if (typeof virtualNow !== "string" || !virtualNow.trim()) {
    throw new Error("virtual_now must be a non-empty ISO timestamp string");
  }
  const date = new Date(virtualNow);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid virtual_now timestamp: ${virtualNow}`);
  }
  return date;
}

export function getLocalParts(virtualNow, timeZone = DEFAULT_TIMEZONE) {
  const date = virtualNow instanceof Date ? virtualNow : parseVirtualNow(virtualNow);
  let tz = timeZone || DEFAULT_TIMEZONE;
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    tz = DEFAULT_TIMEZONE;
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = Number.parseInt(parts.hour, 10) % 24;
  const minute = Number.parseInt(parts.minute, 10);
  const second = Number.parseInt(parts.second, 10);
  const year = Number.parseInt(parts.year, 10);
  const month = Number.parseInt(parts.month, 10);
  const day = Number.parseInt(parts.day, 10);
  const weekday = String(parts.weekday || "").toLowerCase();
  const weekdayIndex = DAY_INDEX[weekday] ?? 0;
  return {
    timeZone: tz,
    year,
    month,
    day,
    weekday,
    weekdayIndex,
    hour,
    minute,
    second,
    localDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    localTime: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    isoWeek: getIsoWeekFromDateParts(year, month, day),
  };
}

export function getIsoWeekFromDateParts(year, month, day) {
  const utc = new Date(Date.UTC(year, month - 1, day));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function addWeeksToIsoWeek(isoWeek, weeksToAdd = 1) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(isoWeek ?? ""));
  if (!match) return isoWeek;
  const year = Number.parseInt(match[1], 10);
  const week = Number.parseInt(match[2], 10);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - (jan4Day - 1));
  const target = new Date(week1Monday);
  target.setUTCDate(week1Monday.getUTCDate() + (week - 1 + weeksToAdd) * 7);
  return getIsoWeekFromDateParts(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate());
}

export function isValidIsoWeek(value) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return false;
  const week = Number.parseInt(match[2], 10);
  return week >= 1 && week <= 53;
}

export function compareIsoWeeks(a, b) {
  const ma = /^(\d{4})-W(\d{2})$/.exec(String(a ?? "").trim());
  const mb = /^(\d{4})-W(\d{2})$/.exec(String(b ?? "").trim());
  if (!ma || !mb) return String(a ?? "").localeCompare(String(b ?? ""));
  const ya = Number.parseInt(ma[1], 10);
  const yb = Number.parseInt(mb[1], 10);
  if (ya !== yb) return ya - yb;
  return Number.parseInt(ma[2], 10) - Number.parseInt(mb[2], 10);
}

export function parseCutoffTime(timeStr) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr ?? "").trim());
  if (!match) return { hour: 18, minute: 0 };
  return {
    hour: Number.parseInt(match[1], 10),
    minute: Number.parseInt(match[2], 10),
  };
}

function parseCutoffEntry(entry) {
  if (typeof entry === "string") {
    const match = /\b(sunday|sun|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat)\b.*?(\d{1,2}:\d{2})/i.exec(entry);
    if (!match) return null;
    const cutoffDay = match[1].toLowerCase();
    const { hour, minute } = parseCutoffTime(match[2]);
    return { cutoffDay: DAY_NAMES[DAY_INDEX[cutoffDay]], hour, minute };
  }
  if (entry && typeof entry === "object") {
    const rawDay = String(entry.day ?? entry.local_day ?? entry.cutoff_day ?? entry.cutoffDay ?? "").trim().toLowerCase();
    const rawTime = entry.time ?? entry.local_time ?? entry.cutoff_time ?? entry.cutoffTime ?? "18:00";
    if (rawDay in DAY_INDEX) {
      const { hour, minute } = parseCutoffTime(rawTime);
      return { cutoffDay: DAY_NAMES[DAY_INDEX[rawDay]], hour, minute };
    }
  }
  return null;
}

/**
 * Infers delivery weekday from order fields or delivered_at timestamp.
 */
export function deriveDeliveryDayFromOrder(order, fallbackDay = "tuesday") {
  const direct = String(order?.delivery_day ?? "").trim().toLowerCase();
  if (direct in DAY_INDEX) return DAY_NAMES[DAY_INDEX[direct]];
  if (order?.delivered_at) {
    const datePart = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(order.delivered_at).trim());
    if (datePart) {
      const d = new Date(Date.UTC(Number(datePart[1]), Number(datePart[2]) - 1, Number(datePart[3])));
      if (!Number.isNaN(d.getTime())) return DAY_NAMES[d.getUTCDay()];
    }
    const parsed = new Date(order.delivered_at);
    if (!Number.isNaN(parsed.getTime())) {
      return getLocalParts(parsed, order.tz || DEFAULT_TIMEZONE).weekday;
    }
  }
  return fallbackDay;
}

/**
 * Normalizes live kitchen_get_cutoffs response while enforcing BR-1/BR-2 defaults.
 */
export function normalizeCutoffSchedule(raw) {
  const tz = (raw && (raw.tz || raw.timezone || raw.time_zone)) || DEFAULT_TIMEZONE;
  const map = { ...CONFIRMED_CUTOFFS };
  const nested = raw?.cutoffs ?? raw?.days ?? raw?.schedule ?? null;
  const source = nested !== null ? nested : (raw && typeof raw === "object" ? raw : null);
  if (source && typeof source === "object" && !Array.isArray(source)) {
    for (const [dKey, entry] of Object.entries(source)) {
      const deliveryDay = String(dKey).trim().toLowerCase();
      if (!(deliveryDay in DAY_INDEX)) continue;
      const parsed = parseCutoffEntry(entry);
      if (parsed) {
        map[DAY_NAMES[DAY_INDEX[deliveryDay]]] = {
          deliveryDay: DAY_NAMES[DAY_INDEX[deliveryDay]],
          cutoffDay: parsed.cutoffDay,
          cutoffHour: parsed.hour,
          cutoffMinute: parsed.minute,
        };
      }
    }
  } else if (Array.isArray(source)) {
    for (const entry of source) {
      if (!entry || typeof entry !== "object") continue;
      const deliveryDay = String(entry.delivery_day ?? entry.deliveryDay ?? entry.day ?? "").trim().toLowerCase();
      const cutoffDay = String(entry.cutoff_day ?? entry.cutoffDay ?? entry.local_day ?? "").trim().toLowerCase();
      const { hour, minute } = parseCutoffTime(entry.cutoff_time ?? entry.cutoffTime ?? entry.local_time ?? entry.time ?? "18:00");
      if (deliveryDay in DAY_INDEX && cutoffDay in DAY_INDEX) {
        map[DAY_NAMES[DAY_INDEX[deliveryDay]]] = {
          deliveryDay: DAY_NAMES[DAY_INDEX[deliveryDay]],
          cutoffDay: DAY_NAMES[DAY_INDEX[cutoffDay]],
          cutoffHour: hour,
          cutoffMinute: minute,
        };
      }
    }
  }
  return { timeZone: tz, cutoffs: map };
}

/**
 * Evaluates whether virtual_now is at or after the packing cutoff for deliveryDay (BR-1, BR-2).
 */
export function evaluateCutoff({ virtualNow, deliveryDay, schedule }) {
  const { timeZone, cutoffs } = schedule || normalizeCutoffSchedule(null);
  const local = getLocalParts(virtualNow, timeZone);
  const normalizedDay = DAY_NAMES[DAY_INDEX[String(deliveryDay ?? "").trim().toLowerCase()]] || "tuesday";
  const rule = cutoffs[normalizedDay] || CONFIRMED_CUTOFFS.tuesday;

  const deliveryIdx = DAY_INDEX[normalizedDay];
  const cutoffIdx = DAY_INDEX[rule.cutoffDay];
  const nowMinutes = local.hour * 60 + local.minute;
  const cutoffMinutes = rule.cutoffHour * 60 + rule.cutoffMinute;

  // Offset relative to Monday=0..Sunday=6 week cycle so Sunday 18:00 precedes Tuesday delivery.
  const monOrder = (idx) => (idx === 0 ? 6 : idx - 1);
  const localMonDay = monOrder(local.weekdayIndex);
  const cutoffMonDay = monOrder(cutoffIdx);
  const deliveryMonDay = monOrder(deliveryIdx);

  let isPastCutoff = false;
  let targetBoxWeek = local.isoWeek;
  if (cutoffMonDay > deliveryMonDay) {
    // e.g., Tuesday box (1) closes Sunday (6) 18:00 before that Tuesday.
    if (localMonDay === cutoffMonDay) {
      targetBoxWeek = addWeeksToIsoWeek(local.isoWeek, 1);
      isPastCutoff = nowMinutes >= cutoffMinutes;
    } else if (localMonDay <= deliveryMonDay) {
      // Monday or Tuesday of this week: this week's Tuesday box closed Sunday 18:00.
      targetBoxWeek = local.isoWeek;
      isPastCutoff = true;
    } else {
      // Wed-Sat: this week's Tuesday has passed; upcoming Tuesday closes Sunday 18:00.
      targetBoxWeek = addWeeksToIsoWeek(local.isoWeek, 1);
      isPastCutoff = false;
    }
  } else {
    // e.g., Thursday box (3) closes Tuesday (1) 18:00; Saturday box (5) closes Thursday (3) 18:00.
    if (localMonDay > deliveryMonDay) {
      // Past this week's delivery day; next box is next week and cutoff hasn't passed yet.
      targetBoxWeek = addWeeksToIsoWeek(local.isoWeek, 1);
      isPastCutoff = false;
    } else if (localMonDay > cutoffMonDay) {
      targetBoxWeek = local.isoWeek;
      isPastCutoff = true;
    } else if (localMonDay === cutoffMonDay && nowMinutes >= cutoffMinutes) {
      targetBoxWeek = local.isoWeek;
      isPastCutoff = true;
    } else {
      targetBoxWeek = local.isoWeek;
      isPastCutoff = false;
    }
  }

  const effectiveWeek = isPastCutoff ? addWeeksToIsoWeek(targetBoxWeek, 1) : targetBoxWeek;
  return {
    deliveryDay: normalizedDay,
    cutoffDay: rule.cutoffDay,
    cutoffTime: `${String(rule.cutoffHour).padStart(2, "0")}:${String(rule.cutoffMinute).padStart(2, "0")}`,
    timeZone: local.timeZone,
    localDate: local.localDate,
    localTime: local.localTime,
    localWeekday: local.weekday,
    currentWeek: local.isoWeek,
    targetBoxWeek,
    effectiveWeek,
    isPastCutoff,
    rolledOver: isPastCutoff,
  };
}
