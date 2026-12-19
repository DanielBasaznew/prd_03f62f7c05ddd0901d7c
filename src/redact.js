import { MAX_SUMMARY_LENGTH } from "./config.js";

const SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._\-~+/=]{8,}/gi,
  /(?:api[_-]?key|secret|token|password|authorization)\s*[:=]\s*["']?[a-z0-9._\-~+/=]{6,}["']?/gi,
  /\bsk-[a-z0-9_\-]{12,}/gi,
  /\bwhsec_[a-z0-9_\-]{8,}/gi,
];

function collectEnvSecrets(extraSecrets = []) {
  const secrets = new Set();
  for (const val of extraSecrets) {
    if (typeof val === "string" && val.length >= 6) secrets.add(val);
  }
  const gwToken = process.env.WORLD_GATEWAY_TOKEN;
  if (typeof gwToken === "string" && gwToken.length >= 4) secrets.add(gwToken);
  for (const [k, v] of Object.entries(process.env)) {
    if (/TOKEN|SECRET|KEY|PASSWORD|AUTH/i.test(k) && typeof v === "string" && v.length >= 8) {
      secrets.add(v);
    }
  }
  return secrets;
}

export function redactSecrets(input, extraSecrets = []) {
  if (input === null || input === undefined) return "";
  let text = typeof input === "string" ? input : JSON.stringify(input);
  for (const secret of collectEnvSecrets(extraSecrets)) {
    text = text.split(secret).join("[REDACTED]");
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }
  return text;
}

export function redactObject(value, extraSecrets = []) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecrets(value, extraSecrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, extraSecrets));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(token|secret|password|authorization|api_?key)$/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactObject(v, extraSecrets);
      }
    }
    return out;
  }
  return String(value);
}

export function truncateText(text, maxLen = MAX_SUMMARY_LENGTH) {
  const clean = redactSecrets(String(text ?? "")).trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(0, maxLen - 3)).trimEnd() + "...";
}
