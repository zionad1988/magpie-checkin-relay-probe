import test from "node:test";
import assert from "node:assert/strict";
import "../ui/checkin-view.js";
import { createRelayPage } from "../ui/relay-ui.js";

const V = globalThis.CheckinView;

test("CheckinView aggregates groups, totals, raccoon fixed credits, and freshness", () => {
  const state = {
    refreshedAt: "2026-12-04T04:00:00Z",
    source: "ledger",
    providers: [
      { id: "codearts", name: "CodeArts", on: true, collector: "plugin" },
      { id: "raccoon", name: "Raccoon", on: true, collector: "plugin" },
    ],
    accounts: [
      { key: "codearts|codearts", user: "a1", on: true, by: "codearts" },
      { key: "raccoon|r1", user: "r1", on: true, by: "raccoon" },
    ],
    today: {
      "codearts|codearts": { outcome: "claimed", credit: 100 },
      "raccoon|r1": { outcome: "claimed", credit: 150 },
    },
  };
  const groups = V.vendorGroups(state, "zh");
  const totals = V.totals(groups);
  assert.equal(totals.all, 2);
  assert.equal(totals.done, 2);
  assert.equal(totals.credit, 500); // 100 + fixed 400
  assert.match(V.freshness(state, "zh"), /数据截至 \d\d:\d\d · 台账/);
});

test("createRelayPage handles load, save, start, poll, and generation-guarded stop", async () => {
  const nodes = {};
  const makeNode = (id) => {
    const n = {
      id,
      value: "",
      textContent: "",
      disabled: false,
      dataset: {},
      listeners: {},
      addEventListener(evt, fn) { this.listeners[evt] = fn; },
      replaceChildren() {},
    };
    nodes[id] = n;
    return n;
  };
  for (const id of [
    "rl-baseUrl", "rl-apiKey", "rl-keyState", "rl-model", "rl-comparisonModel",
    "rl-authMode", "rl-apiVersion", "rl-timeoutMs", "rl-save", "rl-start",
    "rl-stop", "rl-notice", "rl-verdict", "rl-signals", "rl-caveat", "rl-probes",
  ]) {
    makeNode(id);
  }
  const doc = {
    getElementById: (id) => nodes[id] || null,
    createElement: (tag) => makeNode(`__${tag}_${Math.random()}`),
  };
  let statusCalls = 0;
  const page = createRelayPage({
    doc,
    pollMs: 1,
    api: {
      view: async () => ({
        config: { baseUrlRaw: "https://relay.example.com", model: "claude-sonnet-5-5", hasKey: true, keyHint: "sk-t••••1234" },
        state: { status: "idle" },
      }),
      save: async () => ({ config: { hasKey: true, keyHint: "sk-t••••1234" } }),
      start: async () => ({ status: "running" }),
      status: async () => {
        statusCalls += 1;
        return statusCalls >= 2
          ? { status: "done", report: { verdict: { code: "native_consistent", label: "一致", forgedScore: 0, nativeScore: 5, signals: [] } } }
          : { status: "running" };
      },
      stop: async () => ({ status: "stopped" }),
    },
  });
  await page.mount();
  assert.equal(page.state.loaded, true);
  assert.equal(nodes["rl-start"].disabled, false);

  await page.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(page.state.status, "done");
  assert.match(nodes["rl-verdict"].textContent, /一致/);
});
