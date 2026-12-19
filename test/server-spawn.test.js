import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { createMockWorldServer, makeTempStateDir, removeTempStateDir } from "./helpers.js";

describe("src/server.js subprocess integration via src/world.js", () => {
  it("starts on 127.0.0.1, reports health, handles /deliver through world gateway, and exits cleanly", async () => {
    const stateDir = makeTempStateDir();
    const mockWorld = createMockWorldServer({
      token: "spawn-gw-token-987654",
      handlers: {
        helpdesk_get_ticket: () => ({
          ticket_id: "tkt-sp-1",
          customer: "cust-sp",
          order_id: "ord-sp",
          text: "Need to skip next week please",
          status: "open",
        }),
        orders_get: () => ({ order_id: "ord-sp", customer: "cust-sp", delivery_day: "tuesday", total: 3500 }),
        helpdesk_search: () => ({ ticket_ids: ["tkt-sp-1"] }),
        kitchen_get_cutoffs: () => ({ tz: "Europe/Dublin", cutoffs: {} }),
        policy_list: () => ({ pages: [] }),
      },
    });
    const worldUrl = await mockWorld.start();

    const child = spawn(process.execPath, [path.resolve("src/server.js")], {
      env: {
        ...process.env,
        PORT: "0",
        PRODUCT_VERSION: "0.1.0-spawn",
        PRODUCT_STATE_DIR: stateDir,
        WORLD_GATEWAY_URL: worldUrl,
        WORLD_GATEWAY_TOKEN: mockWorld.token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      const listeningUrl = await new Promise((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("server start timeout")), 5000);
        child.stdout.on("data", (chunk) => {
          out += chunk.toString("utf8");
          const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(m[0]);
          }
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("exit", (code) => {
          if (!/http:\/\/127\.0\.0\.1:\d+/.test(out)) {
            clearTimeout(timer);
            reject(new Error(`server exited early with code ${code}`));
          }
        });
      });

      const hRes = await fetch(`${listeningUrl}/health`);
      assert.equal(hRes.status, 200);
      assert.deepEqual(await hRes.json(), { status: "ok", version: "0.1.0-spawn" });

      const dRes = await fetch(`${listeningUrl}/deliver`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          request_id: "req-sp-1",
          kind: "ticket.created",
          virtual_now: "2026-12-20T16:00:00Z",
          payload: { ticket_id: "tkt-sp-1", order_id: "ord-sp" },
        }),
      });
      assert.equal(dRes.status, 200);
      const dJson = await dRes.json();
      assert.equal(dJson.status, "handled");
      assert.match(dJson.summary, /FR-3/);
      assert.ok(mockWorld.calls.some((c) => c.tool === "helpdesk_get_ticket"));
    } finally {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
      await mockWorld.close();
      removeTempStateDir(stateDir);
    }
  });
});
