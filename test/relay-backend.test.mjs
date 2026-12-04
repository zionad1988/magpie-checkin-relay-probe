import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildVerdict,
  createRelayManager,
  normalizeBaseURL,
  redact,
  thinkingFamily,
  tokenizerFamily,
} from "../lib/relay.mjs";

function makeTempConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-crp-relay-"));
}

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("normalizeBaseURL strips suffixes and enforces HTTPS on remote hosts", () => {
  assert.equal(normalizeBaseURL("https://relay.example.com/v1/messages"), "https://relay.example.com");
  assert.equal(normalizeBaseURL("http://127.0.0.1:8080/api/v1/messages/count_tokens"), "http://127.0.0.1:8080/api");
  assert.throws(() => normalizeBaseURL("http://relay.example.com"), /HTTPS/);
  assert.throws(() => normalizeBaseURL("https://user:pass@relay.example.com"), /用户名/);
  assert.throws(() => normalizeBaseURL("https://relay.example.com?foo=1"), /查询参数/);
});

test("redact masks explicit secret, sk- keys, and Bearer tokens", () => {
  const out = redact("err sk-abcdef123456 Bearer tok_1234567890 secret-xyz", "secret-xyz");
  assert.equal(out, "err <REDACTED> Bearer <REDACTED> <REDACTED>");
});

test("family classification and verdict scoring match protocol rules", () => {
  assert.equal(thinkingFamily("claude-sonnet-4-5"), "enabled");
  assert.equal(thinkingFamily("claude-sonnet-4-6"), "adaptive");
  assert.equal(thinkingFamily("claude-3-5-sonnet-20241022"), "none");
  assert.equal(tokenizerFamily("claude-sonnet-4-6"), "claude-pre-47");
  assert.equal(tokenizerFamily("claude-sonnet-5-5"), "claude-47-plus");

  const forged = buildVerdict(
    { status: "tamper_accepted" },
    { status: "mismatch", counted: 100, used: 140, diff: 40, percent: 0.4 },
    { status: "identical", primary: { count: 100 } },
  );
  assert.equal(forged.code, "likely_forged");
  assert.equal(forged.confidence, "high");

  const native = buildVerdict(
    { status: "native_signal" },
    { status: "match", counted: 100 },
    { status: "differ_expected" },
  );
  assert.equal(native.code, "native_consistent");
});

test("createRelayManager executes B1/C1/C2 probes and hides plaintext apiKey", async () => {
  const dir = makeTempConfigDir();
  try {
    const validSignature = "sig_valid_0123456789abcdef";
    let callCount = 0;
    const fakeFetch = async (url, init) => {
      callCount += 1;
      const body = JSON.parse(init.body);
      if (url.endsWith("/v1/messages/count_tokens")) {
        return jsonResponse(200, { input_tokens: body.model === "claude-sonnet-5-5" ? 120 : 100 });
      }
      if (body.messages.length === 1 && body.thinking) {
        return jsonResponse(200, {
          type: "message",
          content: [
            { type: "thinking", thinking: "step", signature: validSignature },
            { type: "text", text: "FINAL=0.05" },
          ],
          usage: { input_tokens: 50 },
        });
      }
      if (body.messages.length === 3) {
        const assistantBlock = body.messages[1].content[0];
        if (assistantBlock.signature === validSignature) {
          return jsonResponse(200, { type: "message", content: [{ type: "text", text: "FINAL=0.05" }] });
        }
        return jsonResponse(400, { error: { message: "Invalid signature in thinking block" } });
      }
      return jsonResponse(200, {
        type: "message",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 120 },
      });
    };

    const mgr = createRelayManager({ configDir: dir, fetchImpl: fakeFetch });
    const saved = mgr.save({
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-my-secret-key-9876",
      model: "claude-sonnet-5-5",
      comparisonModel: "claude-sonnet-4-6",
      authMode: "auto",
      apiVersion: "2026-10-21",
      timeoutMs: 15000,
    });
    assert.equal(saved.config.hasKey, true);
    assert.equal(saved.config.keyHint, "sk-m••••9876");
    assert.equal(saved.config.apiKey, undefined);

    mgr.start();
    for (let i = 0; i < 40 && mgr.status().status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const snap = mgr.status();
    assert.equal(snap.status, "done");
    assert.equal(snap.report.B1.status, "native_signal");
    assert.equal(snap.report.C1.status, "match");
    assert.equal(snap.report.C2.status, "differ_expected");
    assert.equal(snap.report.verdict.code, "native_consistent");
    assert.ok(callCount >= 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
