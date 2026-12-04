import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../lib/server.mjs";
import { createHandoverStarter } from "../index.mjs";

test("HTTP server serves static UI, allows Origin: null CORS, and handles API endpoints", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-crp-srv-"));
  fs.writeFileSync(
    path.join(dir, "plugin-providers.json"),
    JSON.stringify([
      {
        id: "codearts",
        name: "CodeArts",
        checkin: true,
        accounts: [{ key: "codearts", accountId: "user1" }],
      },
    ]),
  );
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ pluginCheckins: { codearts: true } }));

  const srv = await startServer({ port: 0, configDir: dir });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    const htmlRes = await fetch(`${base}/`, { headers: { Origin: "null" } });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("access-control-allow-origin"), "*");
    const html = await htmlRes.text();
    assert.match(html, /id="pane-checkin"/);
    assert.match(html, /id="pane-relay"/);
    assert.doesNotMatch(html, /<iframe/i);

    const traversal = await fetch(`${base}/../package.json`);
    assert.equal(traversal.status, 404);

    const logoRes = await fetch(`${base}/logos/codearts.svg`);
    assert.equal(logoRes.status, 200);

    const stateRes = await fetch(`${base}/api/checkin/state`, { headers: { Origin: "null" } });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers.get("access-control-allow-origin"), "*");
    const state = await stateRes.json();
    assert.equal(state.providers[0].id, "codearts");

    const toggleRes = await fetch(`${base}/api/checkin/set-provider`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "null" },
      body: JSON.stringify({ provider: "codearts", on: false }),
    });
    assert.equal(toggleRes.status, 200);
    const updated = await toggleRes.json();
    assert.equal(updated.providers[0].on, false);

    const headPing = await fetch(`${base}/api/ping`, { method: "HEAD" });
    assert.equal(headPing.status, 200);

    const relaySaveRes = await fetch(`${base}/api/relay/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUrl: "https://relay.example.com", apiKey: "sk-test-123456" }),
    });
    assert.equal(relaySaveRes.status, 200);
    const relayView = await relaySaveRes.json();
    assert.equal(relayView.config.hasKey, true);
    assert.equal(relayView.config.apiKey, undefined);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createHandoverStarter retries EADDRINUSE until retiring host releases port", async () => {
  let tries = 0;
  let closedCalled = false;
  const handover = createHandoverStarter({
    initialAttempts: 5,
    initialDelayMs: 5,
    backgroundDelayMs: 5,
    attachShutdown: false,
    log: () => {},
    warn: () => {},
    starter: async ({ port }) => {
      tries += 1;
      if (tries < 3) {
        const err = new Error("busy");
        err.code = "EADDRINUSE";
        throw err;
      }
      return {
        port,
        close: async () => {
          closedCalled = true;
        },
      };
    },
  });

  const info = await handover.startWithHandover(3489);
  assert.equal(info.port, 3489);
  assert.equal(tries, 3);
  assert.equal(handover.isListening(), true);
  handover.stopAll();
  assert.equal(closedCalled, true);
});

test("createHandoverStarter schedules background takeover if port stays busy past initial attempts", async () => {
  let tries = 0;
  const handover = createHandoverStarter({
    initialAttempts: 2,
    initialDelayMs: 5,
    backgroundDelayMs: 10,
    attachShutdown: false,
    log: () => {},
    warn: () => {},
    starter: async ({ port }) => {
      tries += 1;
      if (tries < 4) {
        const err = new Error("busy");
        err.code = "EADDRINUSE";
        throw err;
      }
      return { port, close: async () => {} };
    },
  });

  const initial = await handover.startWithHandover(3489);
  assert.equal(initial, null);
  for (let i = 0; i < 20 && !handover.isListening(); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(handover.isListening(), true);
  assert.equal(tries, 4);
  handover.stopAll();
});
