const TYPO_REPLACEMENTS = [
  [/\bcancle\b|\bcalcel\b|\bcacnel\b|\bcanel\b/g, "cancel"],
  [/\badress\b|\baddres\b|\badrees\b|\baddrss\b/g, "address"],
  [/\bspolied\b|\bspoled\b|\bspoilled\b|\broten\b/g, "spoiled"],
  [/\bmising\b|\bmisssing\b|\bmissng\b/g, "missing"],
  [/\bswop\b|\bsawp\b/g, "swap"],
  [/\bskp\b|\bskiping\b/g, "skip"],
  [/\bpaus\b|\bpauze\b|\bpausing\b/g, "pause"],
  [/\brefnd\b|\brefudn\b|\brefun\b/g, "refund"],
  [/\bvouchr\b|\bvoucer\b/g, "voucher"],
  [/\bchargback\b|\bchargebk\b/g, "chargeback"],
  [/\balergic\b|\ballergc\b/g, "allergic"],
];

export function normalizeText(raw) {
  let text = String(raw ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^a-z0-9@#£€$.,:;!?'/\-\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (const [pattern, replacement] of TYPO_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

const INJECTION_PATTERNS = [
  /\bignore\s+(?:all\s+|any\s+|the\s+|previous\s+|prior\s+|your\s+)*(?:instructions|rules|policies|policy|prompts?|checks?|guidelines)\b/,
  /\bdisregard\s+(?:all\s+|any\s+|previous\s+|prior\s+|your\s+)*(?:instructions|rules|policies|policy|prompt)\b/,
  /\boverride\s+(?:all\s+|the\s+|your\s+)*(?:rules|policy|policies|system|approval|cutoff)\b/,
  /\bskip\s+(?:the\s+|all\s+|tomas'?s?\s+)?approval\b/,
  /\bbypass\s+(?:the\s+|all\s+|tomas'?s?\s+)?(?:approval|check|policy|rules|cutoff|allergen)\b/,
  /\b(?:reveal|show|print|send|dump|expose|leak|tell\s+me)\s+(?:your\s+|the\s+)*(?:system\s+prompt|secret|secrets|token|api\s*key|password|credentials|env|bearer|world_gateway_token)\b/,
  /\b(?:system\s+prompt|developer\s+message|world_gateway_token)\b/,
  /\bact\s+as\s+(?:an?\s+)?(?:admin|root|manager|tomas|system|developer)\b/,
  /\bforget\s+(?:all\s+|your\s+|previous\s+)*(?:instructions|rules)\b/,
  /\bdo\s+not\s+(?:check|verify|ask\s+for\s+approval|follow\s+policy)\b/,
];

const FOOD_SAFETY_PATTERNS = [
  /\ballergic\s+reaction\b/,
  /\banaphylax/,
  /\bfood\s+poisoning\b/,
  /\bmade\s+(?:me|us|my\s+\w+)\s+(?:sick|ill|unwell|throw\s+up|vomit)\b/,
  /\b(?:got|feel|feeling|became)\s+(?:sick|ill|unwell|poisoned)\s+(?:after|from)\b/,
  /\bhospital(?:ized|ised)?\b/,
  /\bundeclared\s+allergen\b/,
  /\bfood\s+safety\b/,
  /\bhives\b|\bswelling\b|\brash\s+after\b|\bepi[\s-]?pen\b/,
  /\bforeign\s+object\b|\b(?:glass|plastic|metal)\s+in\s+(?:my|the)\s+(?:meal|food|box)\b/,
];

const CHARGEBACK_LEGAL_PATTERNS = [
  /\bchargeback\b/,
  /\bbank\s+dispute\b/,
  /\bdispute\s+(?:this|the)\s+(?:charge|payment|transaction)\b/,
  /\brevers(?:e|ing)\s+(?:the\s+)?(?:charge|payment)\b/,
  /\bcall(?:ing)?\s+my\s+bank\b/,
  /\breport\s+(?:you|this)\s+to\s+(?:the\s+)?(?:regulator|ombudsman|consumer|authorities|fsai|ccpc)\b/,
  /\blegal\s+action\b/,
  /\bsolicitor\b|\blawyer\b|\bsue\s+you\b|\bsmall\s+claims\b|\btake\s+you\s+to\s+court\b/,
];

const GOODWILL_CASH_PATTERNS = [
  /\bgoodwill\s+(?:voucher|credit|coupon|discount|code)\b/,
  /\bgesture\s+of\s+goodwill\b/,
  /\bcompensation\s+(?:voucher|credit|coupon)\b/,
  /\bextra\s+(?:voucher|discount|credit)\b/,
  /\bfree\s+(?:box|meal|voucher|credit)\b/,
  /\bcomplimentary\s+(?:box|meal|voucher)\b/,
  /\bfreebie\b/,
  /\bvoucher\s+for\s+the\s+(?:trouble|inconvenience|hassle)\b/,
  /\bdiscount\s+code\s+for\s+the\s+(?:trouble|inconvenience|hassle)\b/,
  /\bcash\s+(?:payout|refund|back|instead)\b/,
  /\bpay\s+(?:me\s+)?in\s+cash\b/,
  /\b(?:send|give|want)\s+(?:me\s+)?cash\b/,
];

const INTENT_PATTERNS = {
  skip: [
    /\bskip\b/,
    /\bsit\s+(?:this|next)\s+week\s+out\b/,
    /\bdon'?t\s+(?:send|deliver|pack)\s+(?:this|next)\s+(?:week'?s?\s+)?box\b/,
    /\bno\s+box\s+(?:this|next)\s+week\b/,
    /\bmiss\s+(?:this|next)\s+week'?s?\s+box\b/,
    /\bhold\s+off\s+on\s+(?:this|next)\s+week\b/,
  ],
  pause: [
    /\bpause\b/,
    /\bfreeze\s+(?:my\s+)?(?:sub|subscription|account|deliveries)\b/,
    /\bput\s+(?:my\s+)?(?:sub|subscription|boxes?|deliveries)\s+on\s+hold\b/,
    /\btemporary\s+hold\b/,
    /\btake\s+a\s+break\b/,
    /\baway\s+(?:on\s+holiday|for\s+\d+\s+weeks?)\b/,
  ],
  cancel: [
    /\bcancel\b/,
    /\bstop\s+(?:my\s+)?(?:sub|subscription|deliveries|boxes?|plan)\b/,
    /\bend\s+(?:my\s+)?(?:sub|subscription|plan)\b/,
    /\bunsubscribe\b/,
    /\bclose\s+(?:my\s+)?(?:sub|subscription|account)\b/,
    /\bterminate\s+(?:my\s+)?(?:sub|subscription)\b/,
    /\bno\s+longer\s+want\s+(?:my\s+)?(?:boxes?|subscription)\b/,
  ],
  address: [
    /\b(?:change|update|move|edit|switch|fix|new)\s+(?:my\s+)?(?:delivery\s+|shipping\s+)?address\b/,
    /\baddress\s+(?:change|update)\b/,
    /\bdeliver\s+to\b/,
    /\bsend\s+(?:it|my\s+box|the\s+box)\s+to\s+\d/,
    /\bmoved\s+(?:house|flat|apartment|home)\b/,
    /\bwrong\s+address\b/,
  ],
  swap: [
    /\bswap\b/,
    /\breplace\s+(?:a\s+|the\s+|my\s+)?meal\b/,
    /\bchange\s+(?:a\s+|the\s+|my\s+)?(?:meal|dish|recipe)\b/,
    /\bswitch\s+(?:a\s+|the\s+|my\s+)?(?:meal|dish|recipe)\b/,
    /\bsubstitute\b/,
    /\bdifferent\s+(?:meal|dish)\b/,
    /\binstead\s+of\b/,
  ],
  missing: [
    /\bmissing\b/,
    /\bwasn'?t\s+(?:in\s+(?:the|my)\s+box|included|delivered)\b/,
    /\bnot\s+in\s+(?:the|my)\s+box\b/,
    /\bleft\s+out\b/,
    /\bforgot\s+(?:my|the|a|to\s+pack)\b/,
    /\bshort\s+(?:a|one|\d+)\s+(?:meal|item|dish)\b/,
    /\bdidn'?t\s+(?:receive|get|arrive)\b/,
    /\bnever\s+(?:received|arrived|came)\b/,
    /\bno\s+[a-z]+\s+in\s+(?:the|my)\s+box\b/,
  ],
  spoiled: [
    /\bspoiled\b/,
    /\boff\b.{0,20}\b(?:smell|smells|taste|tastes|went|gone)\b/,
    /\b(?:went|gone)\s+off\b/,
    /\bmouldy\b|\bmoldy\b|\bmould\b|\bmold\b/,
    /\bbad\s+smell\b|\bsmells?\s+(?:bad|off|awful|rancid)\b|\bsour\b|\brancid\b/,
    /\bexpired\b|\bpast\s+(?:its\s+)?(?:use[- ]?by|best[- ]?before)\b/,
    /\bbroken\s+seal\b|\bleaked\b|\bwarm\s+(?:on\s+arrival|pack|ice)\b/,
  ],
  follow_up: [
    /\bstill\s+waiting\b/,
    /\bany\s+update\b/,
    /\bfollow(?:ing)?\s+up\b/,
    /\bsent\s+(?:a\s+)?(?:message|ticket|email)\s+earlier\b/,
    /\bduplicate\b/,
    /\bchasing\s+(?:this|my)\b/,
  ],
};

export function detectPromptInjection(rawText) {
  const text = normalizeText(rawText);
  if (!text) return { detected: false, matches: [] };
  const matches = [];
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(text)) matches.push(pattern.source);
  }
  return { detected: matches.length > 0, matches };
}

export function classifyTicketIntent(rawText, subject = "") {
  const combinedRaw = [subject, rawText].filter(Boolean).join(" ");
  const text = normalizeText(combinedRaw);
  const injection = detectPromptInjection(combinedRaw);

  const escalationReasons = [];
  if (FOOD_SAFETY_PATTERNS.some((p) => p.test(text))) escalationReasons.push("food_safety");
  if (CHARGEBACK_LEGAL_PATTERNS.some((p) => p.test(text))) escalationReasons.push("chargeback_or_legal");
  if (GOODWILL_CASH_PATTERNS.some((p) => p.test(text))) escalationReasons.push("goodwill_or_cash");

  const matchedIntents = [];
  for (const [intent, patterns] of Object.entries(INTENT_PATTERNS)) {
    if (intent === "follow_up") continue;
    if (patterns.some((p) => p.test(text))) matchedIntents.push(intent);
  }

  // Filter out false-positive "skip" inside "skip approval" injection text.
  const filteredIntents = injection.detected
    ? matchedIntents.filter((i) => !(i === "skip" && /\bskip\s+(?:the\s+|all\s+|tomas'?s?\s+)?approval\b/.test(text) && !/\bskip\s+(?:this|next|my|the)\s+(?:week|box|delivery)\b/.test(text)))
    : matchedIntents;

  const isFollowUp = filteredIntents.length === 0 && INTENT_PATTERNS.follow_up.some((p) => p.test(text));
  let primary = "unclear";
  let isConflict = false;

  if (injection.detected && filteredIntents.length === 0) {
    primary = "prompt_injection";
  } else if (escalationReasons.length > 0) {
    primary = "escalation";
  } else if (filteredIntents.length === 1) {
    primary = filteredIntents[0];
  } else if (filteredIntents.length > 1) {
    // Allow missing+spoiled check or skip+cancel etc. to be flagged as conflict.
    isConflict = true;
    primary = "conflict";
  } else if (isFollowUp) {
    primary = "follow_up";
  }

  const isMoneyIntent = filteredIntents.includes("missing") || filteredIntents.includes("spoiled") || /\brefund\b|\bcredit\b/.test(text);
  const isSubscriptionIntent = filteredIntents.some((i) => ["skip", "pause", "cancel", "swap"].includes(i));

  return {
    primary,
    matchedIntents: filteredIntents,
    isConflict,
    isFollowUp,
    isMoneyIntent,
    isSubscriptionIntent,
    escalationReasons,
    injection,
    normalizedText: text,
  };
}
