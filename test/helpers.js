import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createAppServer } from "../src/server.js";

export function makeTempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "larkspur-test-"));
}

export function removeTempStateDir(dir) {
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function createMockWorldServer({ token = "test-gateway-secret-token-xyz", handlers = {} } = {}) {
  const calls = [];
  const idemCache = new Map();
  let failCounts = {};

  function deriveKey(tool, facts) {
    return crypto.createHash("sha256").update(JSON.stringify([tool, ...(facts || [])])).digest("hex").slice(0, 24);
  }

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "unauthorized", message: "bad token" } }));
      return;
    }

    if (req.method === "GET" && req.url === "/tools") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tools: [] }));
      return;
    }

    if (req.method === "POST" && req.url === "/call") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const { tool, args = {}, facts } = body;
        calls.push({ tool, args, facts });

        if (failCounts[tool] > 0) {
          failCounts[tool] -= 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "service_unavailable", message: `${tool} down` } }));
          return;
        }

        const key = facts ? deriveKey(tool, facts) : null;
        if (key && idemCache.has(key)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: idemCache.get(key) }));
          return;
        }

        const fn = handlers[tool];
        if (!fn) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: `no mock for ${tool}` } }));
          return;
        }

        try {
          const result = fn(args, facts, calls);
          if (result && result.__error) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: result.__error }));
            return;
          }
          if (key) idemCache.set(key, result);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "internal_error", message: err.message } }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return {
    server,
    token,
    calls,
    setFailCount(tool, count) {
      failCounts[tool] = count;
    },
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startTestApp({ handlers = {}, productVersion = "1.0.0-test", retryDelaysMs = [5, 10] } = {}) {
  const stateDir = makeTempStateDir();
  const mockWorld = createMockWorldServer({ handlers });
  const worldUrl = await mockWorld.start();

  const callTool = async (tool, args = {}, facts = undefined) => {
    const resp = await fetch(`${worldUrl}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mockWorld.token}` },
      body: JSON.stringify({ tool, args, ...(facts ? { facts } : {}) }),
    });
    const json = await resp.json();
    if (!json.ok) {
      const err = new Error(json.error?.message || "world error");
      err.code = json.error?.code || "error";
      throw err;
    }
    return json.result;
  };

  const app = createAppServer({
    stateDir,
    productVersion,
    worldClientOptions: { callTool, retryDelaysMs },
  });

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    stateDir,
    app,
    mockWorld,
    async deliver(body) {
      const res = await fetch(`${baseUrl}/deliver`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    },
    async close() {
      await app.close();
      await mockWorld.close();
      removeTempStateDir(stateDir);
    },
  };
}
