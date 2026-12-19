import http from "node:http";
import { pathToFileURL } from "node:url";
import { ALLOWED_DELIVERY_KINDS, MAX_SUMMARY_LENGTH } from "./config.js";
import { openStateStore } from "./db.js";
import { createWorldClient, OutageError } from "./tools.js";
import { dispatchDelivery } from "./handlers.js";
import { parseVirtualNow } from "./clock.js";
import { redactSecrets, truncateText } from "./redact.js";

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        reject(new Error("empty_body"));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

export function createAppServer({
  stateDir = process.env.PRODUCT_STATE_DIR,
  productVersion = process.env.PRODUCT_VERSION ?? "0.0.0",
  worldClientOptions = undefined,
} = {}) {
  const store = openStateStore(stateDir);
  const world = createWorldClient({
    ...(worldClientOptions || {}),
    onToolEvent(ev) {
      try {
        store.logAudit({
          event: `tool.${ev.tool}`,
          outcome: ev.ok ? "ok" : `error:${ev.code}`,
          details: {
            attempt: ev.attempt,
            retryable: ev.retryable ?? false,
            idempotency_digest: ev.idempotency_digest,
          },
        });
      } catch {
        // Never fail a delivery because of audit logging.
      }
    },
  });

  const server = http.createServer(async (req, res) => {
    const method = req.method || "";
    const urlPath = (req.url || "/").split("?")[0];

    if (method === "GET" && urlPath === "/health") {
      sendJson(res, 200, { status: "ok", version: productVersion });
      return;
    }

    if (method === "POST" && urlPath === "/deliver") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          status: "rejected",
          summary: `Invalid JSON body: ${err.message} (FR-1).`,
        });
        return;
      }

      const requestId = typeof body?.request_id === "string" ? body.request_id.trim() : "";
      const kind = typeof body?.kind === "string" ? body.kind.trim() : "";
      const virtualNow = typeof body?.virtual_now === "string" ? body.virtual_now.trim() : "";
      const payload = body?.payload;

      if (!requestId || !kind || !virtualNow || payload === undefined || payload === null || typeof payload !== "object") {
        sendJson(res, 400, {
          status: "rejected",
          summary: "Delivery must include request_id, kind, virtual_now, and payload object (FR-1).",
        });
        return;
      }

      // Unknown kind: reject immediately with ZERO tool calls and ZERO state writes (FR-2, AC-2).
      if (!ALLOWED_DELIVERY_KINDS.has(kind)) {
        sendJson(res, 200, {
          status: "rejected",
          summary: truncateText(`Unknown delivery kind "${kind}"; rejected with zero tool calls or state writes (FR-2).`, MAX_SUMMARY_LENGTH),
        });
        return;
      }

      // Exact request_id replay: return cached result and change nothing (NFR-1, AC-16).
      const cached = store.getRequestResult(requestId);
      if (cached) {
        sendJson(res, 200, { status: cached.status, summary: cached.summary });
        return;
      }

      try {
        parseVirtualNow(virtualNow);
      } catch {
        sendJson(res, 400, {
          status: "rejected",
          summary: "Invalid virtual_now timestamp; rejected with zero state changes (FR-1, NFR-3).",
        });
        return;
      }

      try {
        const result = await dispatchDelivery({
          world,
          store,
          requestId,
          kind,
          virtualNow,
          payload,
        });
        const response = {
          status: result.status,
          summary: truncateText(result.summary, MAX_SUMMARY_LENGTH),
        };
        store.saveRequestResult({
          request_id: requestId,
          kind,
          status: response.status,
          summary: response.summary,
          virtual_now: virtualNow,
        });
        sendJson(res, 200, response);
      } catch (err) {
        const isOutage = err instanceof OutageError || err?.name === "OutageError";
        const msg = redactSecrets(err?.message ?? "Internal service error");
        store.logAudit({
          request_id: requestId,
          event: isOutage ? "delivery.outage_503" : "delivery.error_503",
          outcome: "503",
          virtual_now: virtualNow,
          details: { kind, error: msg, code: err?.code ?? "error" },
        });
        // Outage semantics: return HTTP 503 with NO cached final answer (NFR-2, AC-17).
        sendJson(res, 503, {
          error: "service_unavailable",
          summary: truncateText(
            `Temporary client service outage while processing ${kind}; no completion claimed and no final answer cached. Please retry (NFR-2).`,
            MAX_SUMMARY_LENGTH
          ),
        });
      }
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  async function close() {
    await new Promise((resolve) => server.close(() => resolve()));
    store.close();
  }

  return { server, store, world, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const app = createAppServer();
  app.server.listen(port, "127.0.0.1", () => {
    const addr = app.server.address();
    const listeningPort = typeof addr === "object" && addr ? addr.port : port;
    process.stdout.write(`Larkspur Pantry Box Desk listening on http://127.0.0.1:${listeningPort}\n`);
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
