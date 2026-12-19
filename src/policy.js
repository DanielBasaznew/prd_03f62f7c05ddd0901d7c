import { CONFIRMED_CUTOFFS, DEFAULT_TIMEZONE } from "./config.js";
import { normalizeCutoffSchedule } from "./clock.js";
import { pickArray, pickText, unwrapRecord } from "./normalize.js";

/**
 * Fetches live kitchen cutoffs from kitchen_get_cutoffs (FR-17, BR-1, C-4).
 * Confirmed Irish-time cutoffs always supersede stale policy pages (e.g. 48-hour page).
 */
export async function readCutoffSchedule(world) {
  const raw = await world.kitchenGetCutoffs();
  const normalized = normalizeCutoffSchedule(raw);
  return {
    timeZone: normalized.timeZone || DEFAULT_TIMEZONE,
    cutoffs: normalized.cutoffs || { ...CONFIRMED_CUTOFFS },
    raw,
    source: "kitchen_get_cutoffs",
    overridesStalePolicy: true,
  };
}

/**
 * Read-only lookup of public policy pages (FR-17, C-4, AC-21).
 * Never mutates policies; flags any stale 48-hour box-change policy as superseded by BR-1.
 */
export async function readPolicyReference(world, { pageId = null, matchTitle = null } = {}) {
  const listRaw = await world.policyList();
  const pages = pickArray(listRaw, ["pages", "policies", "items", "results"]);
  let target = null;

  if (pageId) {
    target = pages.find((p) => {
      const id = typeof p === "string" ? p : pickText(p, ["page_id", "pageId", "id"]);
      return id === pageId;
    }) ?? { id: pageId };
  } else if (matchTitle) {
    const needle = String(matchTitle).toLowerCase();
    target = pages.find((p) => {
      if (typeof p === "string") return p.toLowerCase().includes(needle);
      const title = pickText(p, ["title", "name", "page_id", "id"]).toLowerCase();
      return title.includes(needle);
    }) ?? null;
  }

  let page = null;
  let superseded = false;
  if (target) {
    const id = typeof target === "string" ? target : pickText(target, ["page_id", "pageId", "id"]);
    if (id) {
      const pageRaw = await world.policyRead(id);
      const rec = unwrapRecord(pageRaw, "page");
      const content = pickText(rec, ["text", "content", "body"]);
      const title = pickText(rec, ["title", "name"]);
      superseded = /48[\s-]*hour/i.test(content) && /chang(?:e|ing)\s+your\s+box|cutoff|cut-off/i.test(`${title} ${content}`);
      page = { id, title, content, updated_at: pickText(rec, ["updated_at", "last_updated", "updatedAt"]), superseded };
    }
  }

  return {
    pages,
    page,
    supersededByConfirmedRules: superseded,
    authoritativeRule: superseded ? "BR-1" : null,
  };
}
