const ALLERGEN_ALIASES = Object.freeze({
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts", "satay"],
  peanuts: ["peanut", "peanuts", "groundnut", "groundnuts", "satay"],
  nut: ["nut", "nuts", "tree nut", "tree nuts", "peanut", "peanuts", "almond", "almonds", "walnut", "walnuts", "cashew", "cashews", "hazelnut", "hazelnuts", "pistachio", "pistachios", "pecan", "pecans", "macadamia", "brazil nut", "pesto", "praline", "satay"],
  nuts: ["nut", "nuts", "tree nut", "tree nuts", "peanut", "peanuts", "almond", "almonds", "walnut", "walnuts", "cashew", "cashews", "hazelnut", "hazelnuts", "pistachio", "pistachios", "pecan", "pecans", "macadamia", "brazil nut", "pesto", "praline", "satay"],
  "tree nuts": ["tree nut", "tree nuts", "almond", "almonds", "walnut", "walnuts", "cashew", "cashews", "hazelnut", "hazelnuts", "pistachio", "pistachios", "pecan", "pecans", "macadamia", "brazil nut", "pesto"],
  dairy: ["dairy", "milk", "cheese", "cream", "butter", "yogurt", "yoghurt", "lactose", "whey", "casein", "parmesan", "mozzarella", "cheddar", "feta", "ricotta", "mascarpone"],
  milk: ["milk", "dairy", "cheese", "cream", "butter", "yogurt", "yoghurt", "lactose", "whey", "parmesan", "mozzarella", "cheddar", "feta"],
  gluten: ["gluten", "wheat", "barley", "rye", "spelt", "couscous", "orzo", "pasta", "bread", "flour", "seitan"],
  wheat: ["wheat", "gluten", "couscous", "orzo", "pasta", "bread", "flour"],
  shellfish: ["shellfish", "prawn", "prawns", "shrimp", "crab", "lobster", "mussel", "mussels", "scallop", "scallops", "clam", "clams", "oyster", "oysters", "crustacean", "crustaceans"],
  crustaceans: ["crustacean", "crustaceans", "prawn", "prawns", "shrimp", "crab", "lobster"],
  fish: ["fish", "salmon", "cod", "tuna", "haddock", "mackerel", "trout", "sardine", "anchovy", "anchovies", "sea bass", "seabass"],
  egg: ["egg", "eggs", "mayo", "mayonnaise", "aioli"],
  eggs: ["egg", "eggs", "mayo", "mayonnaise", "aioli"],
  soy: ["soy", "soya", "tofu", "tempeh", "edamame", "miso", "tamari"],
  soya: ["soy", "soya", "tofu", "tempeh", "edamame", "miso", "tamari"],
  sesame: ["sesame", "tahini", "hummus"],
  celery: ["celery", "celeriac"],
  mustard: ["mustard"],
  sulphites: ["sulphite", "sulphites", "sulfite", "sulfites"],
  sulfites: ["sulphite", "sulphites", "sulfite", "sulfites"],
  molluscs: ["mollusc", "molluscs", "mussel", "mussels", "squid", "calamari", "octopus", "clam", "clams", "oyster", "oysters"],
  lupin: ["lupin"],
});

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeMealEntry(entry) {
  if (typeof entry === "string") {
    const name = entry.trim();
    return name ? { name, allergens: [] } : null;
  }
  if (entry && typeof entry === "object") {
    const name = String(entry.name ?? entry.meal ?? entry.title ?? entry.id ?? "").trim();
    const rawAllergens = Array.isArray(entry.allergens)
      ? entry.allergens
      : Array.isArray(entry.declared_allergens)
        ? entry.declared_allergens
        : Array.isArray(entry.contains)
          ? entry.contains
          : [];
    const allergens = rawAllergens.map((a) => String(a ?? "").trim().toLowerCase()).filter(Boolean);
    return name ? { name, allergens } : null;
  }
  return null;
}

function stripNegatedAllergens(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\b[a-z]+[\s-]free\b/g, " ")
    .replace(/\b(?:no|without|free\s+of)\s+[a-z]+(?:\s+or\s+[a-z]+)?\b/g, " ");
}

function matchesAllergenTerm(declared, candidateTerm) {
  const d = declared.trim().toLowerCase();
  const c = candidateTerm.trim().toLowerCase();
  if (!d || !c) return false;
  if (d === c || `${d}s` === c || d === `${c}s`) return true;
  const dAliases = ALLERGEN_ALIASES[d] || [];
  const cAliases = ALLERGEN_ALIASES[c] || [];
  if (dAliases.includes(c) || cAliases.includes(d)) return true;
  return dAliases.some((a) => cAliases.includes(a));
}

function textContainsAllergen(text, declared) {
  const cleaned = stripNegatedAllergens(text);
  const terms = new Set([declared, ...(ALLERGEN_ALIASES[declared] || [])]);
  if (declared.endsWith("s") && declared.length > 3) terms.add(declared.slice(0, -1));
  for (const term of terms) {
    const rx = new RegExp(`\\b${escapeRegex(term)}\\b`, "i");
    if (rx.test(cleaned)) return true;
  }
  return false;
}

export function findMealConflicts(mealName, mealAllergens = [], declaredAllergens = []) {
  const declared = [...new Set(declaredAllergens.map((a) => String(a ?? "").trim().toLowerCase()).filter(Boolean))];
  if (declared.length === 0) return [];
  const conflicts = new Set();
  for (const d of declared) {
    if (mealAllergens.some((a) => matchesAllergenTerm(d, a))) {
      conflicts.add(d);
    } else if (mealName && textContainsAllergen(mealName, d)) {
      conflicts.add(d);
    }
  }
  return [...conflicts];
}

export function collectSwapOptions({ subscription, order, ticket }) {
  const candidates = [
    subscription?.raw?.available_swaps,
    subscription?.raw?.swaps,
    subscription?.raw?.swap_options,
    subscription?.raw?.alternatives,
    subscription?.raw?.options,
    subscription?.raw?.menu,
    order?.raw?.available_swaps,
    order?.raw?.swap_options,
    ticket?.raw?.available_swaps,
  ];
  const options = [];
  const seen = new Set();
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const norm = normalizeMealEntry(item);
      if (!norm) continue;
      const key = norm.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      options.push(norm);
    }
  }
  return options;
}

export function collectKnownMeals({ subscription, order, ticket }) {
  const options = collectSwapOptions({ subscription, order, ticket });
  const seen = new Set(options.map((o) => o.name.toLowerCase()));
  for (const list of [subscription?.meals, order?.items]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const norm = normalizeMealEntry(item);
      if (!norm) continue;
      const key = norm.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      options.push(norm);
    }
  }
  return options;
}

function cleanMealPhrase(raw) {
  return String(raw ?? "")
    .replace(/\b(?:please|thanks|thank\s+you|pls|plz|if\s+possible|for\s+(?:this|next)\s+week(?:'s\s+box)?|in\s+(?:my|the)\s+(?:next\s+)?box)\b/gi, " ")
    .replace(/[?.!,;:]+$/g, "")
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractRequestedMeal(ticket, knownMeals = []) {
  const raw = ticket?.raw || {};
  for (const key of ["requested_meal", "swap_meal", "target_meal", "new_meal", "meal"]) {
    if (typeof raw[key] === "string" && raw[key].trim()) return raw[key].trim();
  }
  const text = String(ticket?.text ?? "").trim();
  if (!text) return "";

  const patterns = [
    /\b(?:swap|switch|change|replace|substitute)\b.{0,40}?\b(?:to|for|with|into)\s+([^.!?\n;]{2,80})/i,
    /\b([^.!?\n;]{2,60}?)\s+instead\s+of\b/i,
  ];
  for (const p of patterns) {
    const m = p.exec(text);
    if (m && m[1]) {
      const cleaned = cleanMealPhrase(m[1]);
      if (cleaned.length >= 2 && !/^(?:a|the|my|this|next)\s+(?:meal|dish|box|one)$/i.test(cleaned)) {
        return cleaned;
      }
    }
  }

  const lower = text.toLowerCase();
  const sorted = [...knownMeals].sort((a, b) => b.name.length - a.name.length);
  for (const meal of sorted) {
    if (meal.name.length >= 3 && lower.includes(meal.name.toLowerCase())) {
      return meal.name;
    }
  }
  return "";
}

export function evaluateSwapSafety({ subscription, order, ticket }) {
  const declaredAllergens = subscription?.allergens || [];
  const availableSwaps = collectSwapOptions({ subscription, order, ticket });
  const knownMeals = collectKnownMeals({ subscription, order, ticket });
  const requestedMeal = extractRequestedMeal(ticket, knownMeals);

  const ticketAllergens = [
    ...(Array.isArray(ticket?.raw?.requested_allergens) ? ticket.raw.requested_allergens : []),
    ...(Array.isArray(ticket?.raw?.meal_allergens) ? ticket.raw.meal_allergens : []),
  ].map((a) => String(a ?? "").trim().toLowerCase()).filter(Boolean);

  if (requestedMeal) {
    const needle = requestedMeal.toLowerCase();
    const matchedEntry = knownMeals.find(
      (m) => m.name.toLowerCase() === needle || m.name.toLowerCase().includes(needle) || needle.includes(m.name.toLowerCase())
    );
    const mealAllergens = [...new Set([...(matchedEntry?.allergens || []), ...ticketAllergens])];
    const conflicts = findMealConflicts(matchedEntry?.name || requestedMeal, mealAllergens, declaredAllergens);
    if (conflicts.length > 0) {
      return {
        safe: false,
        reason: "requested_meal_allergen",
        requestedMeal: matchedEntry?.name || requestedMeal,
        matchedAllergens: conflicts,
        availableSwaps,
      };
    }
    return {
      safe: true,
      reason: "safe",
      requestedMeal: matchedEntry?.name || requestedMeal,
      matchedAllergens: [],
      availableSwaps,
    };
  }

  if (availableSwaps.length > 0 && declaredAllergens.length > 0) {
    const evaluated = availableSwaps.map((opt) => ({
      ...opt,
      conflicts: findMealConflicts(opt.name, opt.allergens, declaredAllergens),
    }));
    const safeOptions = evaluated.filter((o) => o.conflicts.length === 0);
    if (safeOptions.length === 0) {
      const allConflicts = [...new Set(evaluated.flatMap((o) => o.conflicts))];
      return {
        safe: false,
        reason: availableSwaps.length === 1 ? "only_available_swap_unsafe" : "all_swaps_unsafe",
        requestedMeal: availableSwaps[0].name,
        matchedAllergens: allConflicts,
        availableSwaps,
      };
    }
  }

  return {
    safe: null,
    reason: "meal_unspecified",
    requestedMeal: "",
    matchedAllergens: [],
    availableSwaps,
  };
}
