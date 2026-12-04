import net from "node:net";
import path from "node:path";
import { readJSONSafe, resolveMagpieConfigDir, writeJSONAtomic } from "./checkin.mjs";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const COMPARISON_MODEL = "claude-sonnet-4-6";
export const DEFAULT_API_VERSION = "2026-10-21";
export const LEGACY_API_VERSION = "2023-06-01";
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 45_000;
export const MIN_TIMEOUT_MS = 5_000;
export const MAX_TIMEOUT_MS = 120_000;
export const USER_AGENT = "Magpie-Relay-Probe/1.0";
export const AUTH_MODES = ["auto", "x-api-key", "bearer", "both"];

export const B1_PROMPT =
  "Work through this problem carefully before answering. " +
  "A bat and a ball cost $1.10 total. The bat costs $1.00 more than the ball. " +
  "How much does the ball cost? Show the steps, and end with exactly one line: FINAL=<number>";

export const TOKEN_TEXT =
  "Tokenizer probe. 请只回复 OK。\n" +
  "下面是一段混合中英文、代码和 JSON 的样本：\n" +
  "函数 f(x) 返回 x 的平方；当 x=17 时结果为 289。\n" +
  "```js\n" +
  'const rows = [{"id":1,"name":"鲸鱼","ok":true},{"id":2,"name":"猫娘","ok":false}];\n' +
  'console.log(rows.filter(row => row.ok).map(row => row.name).join(","));\n' +
  "```\n" +
  'JSON: {"temperature":0.2,"tokens":["中文","English","emoji: 🐟"]}\n' +
  "不要解释，只回复 OK。";

export const VERDICT_CAVEAT =
  "行为指纹不是身份证明；高质量中转层可以伪造单个信号，结论应结合多项证据。";

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const KEY_PATTERN = /\b(sk-[A-Za-z0-9_-]{6,})\b/g;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const VERSION_HINT_RE = /anthropic-version|api[\s_-]?version|unsupported[\s_-]?version|version[\s_-]header/i;
const SIGNATURE_HINT_RE = /signature|thinking|verif|tamper|modified/i;
const THINKING_ERR_RE = /thinking|display|budget_tokens/i;

export class RelayError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  if (net.isIP(h) === 4) return h.startsWith("127.");
  if (net.isIP(h) === 6) return h === "::1" || h === "::ffff:127.0.0.1";
  return false;
}

export function normalizeBaseURL(raw) {
  const text = String(raw ?? "").trim();
  if (!text) throw new RelayError("BASE_URL_REQUIRED", "请填写 Base URL");
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new RelayError("BASE_URL_INVALID", "Base URL 不是有效 URL");
  }
  const scheme = u.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new RelayError("BASE_URL_SCHEME", "Base URL 只支持 HTTPS（本机回环可用 HTTP）");
  }
  if (u.username || u.password) {
    throw new RelayError("BASE_URL_CREDENTIALS", "Base URL 不能包含用户名或密码");
  }
  if (u.search || text.includes("?")) {
    throw new RelayError("BASE_URL_QUERY", "Base URL 不能包含查询参数，请只填写协议、主机和路径");
  }
  if (u.hash || text.includes("#")) {
    throw new RelayError("BASE_URL_HASH", "Base URL 不能包含 # 片段");
  }
  if (!u.hostname) {
    throw new RelayError("BASE_URL_INVALID", "Base URL 缺少主机名");
  }
  if (scheme === "http" && !isLoopbackHost(u.hostname)) {
    throw new RelayError("BASE_URL_INSECURE", "非本机地址必须使用 HTTPS");
  }
  let p = u.pathname.replace(/\/+$/, "");
  for (const suffix of ["/v1/messages/count_tokens", "/v1/messages"]) {
    if (p.endsWith(suffix)) {
      p = p.slice(0, -suffix.length);
      break;
    }
  }
  if (p.endsWith("/v1")) p = p.slice(0, -3);
  return `${scheme}://${u.host}${p}`.replace(/\/+$/, "");
}

export function publicBaseURL(raw) {
  try {
    return normalizeBaseURL(raw);
  } catch {
    return "<invalid>";
  }
}

export function validateModel(value, fallback) {
  const model = String(value ?? "").trim() || fallback;
  if (!MODEL_PATTERN.test(model)) {
    throw new RelayError("MODEL_INVALID", "模型 ID 格式无效");
  }
  return model;
}

export function validateApiVersion(value) {
  const version = String(value ?? "").trim() || DEFAULT_API_VERSION;
  if (!VERSION_PATTERN.test(version)) {
    throw new RelayError("API_VERSION_INVALID", "API 版本格式应为 YYYY-MM-DD");
  }
  return version;
}

export function validateAuthMode(value) {
  const mode = String(value ?? "").trim() || "auto";
  if (!AUTH_MODES.includes(mode)) {
    throw new RelayError("AUTH_MODE_INVALID", "认证方式必须是 auto、x-api-key、bearer 或 both");
  }
  return mode;
}

export function normalizeTimeoutMs(ms) {
  const n = Number(ms || 0);
  if (!n) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
    throw new RelayError("TIMEOUT_INVALID", `超时应在 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 毫秒之间`);
  }
  return Math.round(n);
}

export function redact(value, secret = "") {
  let text = String(value ?? "");
  if (secret) text = text.split(secret).join("<REDACTED>");
  text = text.replace(KEY_PATTERN, "<REDACTED>");
  text = text.replace(BEARER_PATTERN, "$1<REDACTED>");
  return text;
}

export function maskKeyHint(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function thinkingFamily(model) {
  const id = String(model || "").toLowerCase();
  if (id.includes("claude-3-7")) return "enabled";
  if (/claude-3-5|claude-3-(?:opus|haiku|sonnet)|claude-3(?:\.0)?(?:-|$)/.test(id)) return "none";
  if (/claude-(?:sonnet|opus|haiku)-4-(?:0|1|5)(?:-|$)/.test(id)) return "enabled";
  if (id.includes("claude-sonnet-4-2025") || id.includes("claude-opus-4-2025") || id.includes("claude-haiku-4-2025")) {
    return "enabled";
  }
  if (/claude-(?:sonnet|opus|haiku)-4-6/.test(id)) return "adaptive";
  if (/claude-(?:sonnet|opus|haiku|fable)-5(?:-|$)/.test(id)) return "adaptive";
  return "unknown";
}

function thinkingCandidates(model) {
  const fam = thinkingFamily(model);
  if (fam === "none") return [null];
  if (fam === "enabled") {
    return [
      { type: "enabled", budget_tokens: 1024 },
      { type: "adaptive" },
    ];
  }
  return [
    { type: "adaptive", display: "summarized" },
    { type: "adaptive" },
    { type: "enabled", budget_tokens: 1024 },
  ];
}

export function tokenizerFamily(model) {
  const id = String(model || "").toLowerCase();
  const isNew =
    /claude-(?:sonnet|opus|haiku)-5(?:-|$)/.test(id) ||
    /claude-(?:fable|mythos)-5(?:-|$)/.test(id) ||
    id.includes("claude-mythos-preview") ||
    /claude-(?:sonnet|opus|haiku)-4-(?:7|8)(?:-|$)/.test(id);
  if (isNew) return "claude-47-plus";
  if (/claude-(?:3|4)(?:-|$)/.test(id) || /claude-(?:sonnet|opus|haiku)-4(?:-|$)/.test(id)) {
    return "claude-pre-47";
  }
  return "unknown";
}

function detectSurface(result) {
  const data = result?.json;
  if (!data || typeof data !== "object") return "unknown";
  if (data.type === "message" && Array.isArray(data.content)) return "anthropic";
  if (data.object === "chat.completion" || Array.isArray(data.choices)) return "openai";
  return "unknown";
}

function classifyFirstError(result) {
  if (result.kind === "network") return "network_error";
  if (result.kind === "aborted") return "aborted";
  if (result.status === 401 || result.status === 403) return "auth_error";
  if (result.status === 404) return "endpoint_not_found";
  if (result.status === 429 || result.status >= 500) return "transient_error";
  return `http_${result.status}`;
}

function classifyReplay(result) {
  if (result.ok) {
    return detectSurface(result) === "anthropic" ? "accepted" : "invalid_response";
  }
  if (result.kind === "network") return "network_error";
  if (result.kind === "aborted") return "aborted";
  if (result.status === 401 || result.status === 403) return "auth_error";
  if (result.status === 429 || result.status >= 500) return "transient_error";
  if (result.status === 400 || result.status === 422) {
    return SIGNATURE_HINT_RE.test(result.message || "") ? "rejected" : "rejected_other";
  }
  return `http_${result.status}`;
}

function errorMessage(parsed, text) {
  if (parsed && typeof parsed === "object") {
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
      return parsed.error.message;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message;
    }
  }
  return String(text || "").trim();
}

function headersFor(mode, key, version) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "anthropic-version": version,
    "user-agent": USER_AGENT,
  };
  if (mode === "x-api-key" || mode === "both") headers["x-api-key"] = key;
  if (mode === "bearer" || mode === "both") headers.authorization = `Bearer ${key}`;
  return headers;
}

function usageInputTokens(result) {
  const data = result?.json;
  if (!data || typeof data !== "object") return null;
  if (data.usage && typeof data.usage === "object" && typeof data.usage.input_tokens === "number") {
    return data.usage.input_tokens;
  }
  if (typeof data.input_tokens === "number") return data.input_tokens;
  return null;
}

function thinkingDropNote(result) {
  const list = result?.json?.input_transformations;
  if (!Array.isArray(list)) return "";
  for (const item of list) {
    try {
      const text = JSON.stringify(item);
      if (/thinking/i.test(text) && /drop|remov|discard/i.test(text)) {
        return text.length > 300 ? text.slice(0, 300) : text;
      }
    } catch {
      // ignore
    }
  }
  return "";
}

export class RelayClient {
  constructor(cfg, fetchImpl = globalThis.fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.messagesUrl = `${cfg.baseUrl}/v1/messages`;
    this.countsUrl = `${cfg.baseUrl}/v1/messages/count_tokens`;
    this.preferred = cfg.authMode === "auto" ? "x-api-key" : cfg.authMode;
    this.version = cfg.apiVersion;
    this.versionStopped = false;
  }

  async roundTrip(signal, url, body, mode) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), this.cfg.timeoutMs);
    const onOuterAbort = () => controller.abort(signal.reason || new Error("aborted"));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { ok: false, status: 0, json: null, message: "探测已中止", kind: "aborted" };
      }
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: headersFor(mode, this.cfg.apiKey, this.version),
        body: JSON.stringify(body),
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        return { ok: false, status: res.status, json: null, message: "目标返回了重定向，探测不跟随", kind: "network" };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_RESPONSE_BYTES) {
        return { ok: false, status: res.status, json: null, message: "响应超过 2 MiB 上限", kind: "" };
      }
      const text = buf.toString("utf8");
      let parsed = null;
      if (text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      const ok = res.status >= 200 && res.status < 300;
      let message = "";
      if (!ok) {
        message = redact(errorMessage(parsed, text), this.cfg.apiKey).slice(0, 600);
        if (!message) message = "上游返回空响应";
      }
      return {
        ok,
        status: res.status,
        json: parsed,
        message,
        requestId: typeof parsed?.request_id === "string" ? parsed.request_id : "",
        kind: "",
      };
    } catch (error) {
      if (signal?.aborted) {
        return { ok: false, status: 0, json: null, message: "探测已中止", kind: "aborted" };
      }
      const msg = error?.name === "AbortError" ? "请求超时" : String(error?.message || error || "网络错误");
      return { ok: false, status: 0, json: null, message: redact(msg, this.cfg.apiKey), kind: "network" };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onOuterAbort);
    }
  }

  async send(signal, url, body) {
    let modes = [this.cfg.authMode];
    if (this.cfg.authMode === "auto") {
      const other = this.preferred === "bearer" ? "x-api-key" : "bearer";
      modes = other !== this.preferred ? [this.preferred, other] : [this.preferred];
    }
    let last = null;
    for (let i = 0; i < modes.length; i += 1) {
      const result = await this.roundTrip(signal, url, body, modes[i]);
      if ((result.status === 401 || result.status === 403) && i < modes.length - 1) {
        last = result;
        continue;
      }
      if (result.ok) this.preferred = modes[i];
      return result;
    }
    return last || { ok: false, status: 401, json: null, message: "认证失败", kind: "" };
  }

  async call(signal, url, body) {
    const result = await this.send(signal, url, body);
    if (
      !result.ok &&
      result.status === 400 &&
      this.version === DEFAULT_API_VERSION &&
      !this.versionStopped &&
      VERSION_HINT_RE.test(result.message || "")
    ) {
      this.versionStopped = true;
      const prev = this.version;
      this.version = LEGACY_API_VERSION;
      const retried = await this.send(signal, url, body);
      if (!retried.ok) this.version = prev;
      return retried;
    }
    return result;
  }

  messages(signal, body) {
    return this.call(signal, this.messagesUrl, body);
  }

  countTokens(signal, body) {
    return this.call(signal, this.countsUrl, body);
  }
}

async function replay(signal, client, model, blocks, index, tamper, thinking) {
  const content = structuredClone(blocks);
  if (tamper && index >= 0 && index < content.length) {
    const block = content[index];
    if (block && typeof block === "object") {
      const field = block.type === "redacted_thinking" ? "data" : "signature";
      const sig = typeof block[field] === "string" ? block[field] : "";
      if (sig) {
        const pos = Math.floor(sig.length / 2);
        const rep = sig[pos] === "A" ? "B" : "A";
        block[field] = sig.slice(0, pos) + rep + sig.slice(pos + 1);
      }
    }
  }
  const body = {
    model,
    max_tokens: 2048,
    messages: [
      { role: "user", content: B1_PROMPT },
      { role: "assistant", content },
      { role: "user", content: "Repeat the final line exactly, with no extra text." },
    ],
  };
  if (thinking) body.thinking = thinking;
  const result = await client.messages(signal, body);
  const out = {
    status: classifyReplay(result),
    httpStatus: result.status,
    message: result.message,
  };
  const usage = usageInputTokens(result);
  if (usage !== null) out.usage = usage;
  const dropped = thinkingDropNote(result);
  if (dropped) out.dropped = dropped;
  return out;
}

async function replayWithoutThinking(signal, client, model, blocks, thinking) {
  const content = blocks.filter((b) => !(b && (b.type === "thinking" || b.type === "redacted_thinking")));
  if (!content.length) return null;
  const body = {
    model,
    max_tokens: 2048,
    messages: [
      { role: "user", content: B1_PROMPT },
      { role: "assistant", content },
      { role: "user", content: "Repeat the final line exactly, with no extra text." },
    ],
  };
  if (thinking) body.thinking = thinking;
  const result = await client.messages(signal, body);
  const out = {
    status: classifyReplay(result),
    httpStatus: result.status,
    message: result.message,
  };
  const usage = usageInputTokens(result);
  if (usage !== null) out.usage = usage;
  return out;
}

async function probeB1(signal, client, cfg) {
  const candidates = thinkingCandidates(cfg.model);
  let thinking = null;
  let first = null;
  let thinkingRejected = false;
  for (const candidate of candidates) {
    const body = {
      model: cfg.model,
      max_tokens: 2048,
      messages: [{ role: "user", content: B1_PROMPT }],
    };
    if (candidate) body.thinking = candidate;
    first = await client.messages(signal, body);
    if (first.ok) {
      thinking = candidate;
      break;
    }
    thinkingRejected = first.status === 400 && THINKING_ERR_RE.test(first.message || "");
    if (!thinkingRejected) break;
  }
  if (!first || !first.ok) {
    const status = thinkingRejected ? "thinking_unsupported" : classifyFirstError(first);
    const message = thinkingRejected
      ? "目标拒绝所有 thinking 配置，无法进行签名重放"
      : (first?.message || "首个请求失败");
    return { id: "B1", status, surface: "unknown", httpStatus: first?.status || 0, message };
  }
  const surface = detectSurface(first);
  if (surface !== "anthropic") {
    return {
      id: "B1",
      status: "unsupported_surface",
      surface,
      httpStatus: first.status,
      message: surface === "openai"
        ? "目标返回 OpenAI 兼容形状，不是 Anthropic Messages API"
        : "目标响应不是 Anthropic Messages 形状",
    };
  }
  const blocks = Array.isArray(first.json?.content) ? first.json.content : [];
  const index = blocks.findIndex((b) => b && (b.type === "thinking" || b.type === "redacted_thinking"));
  const contentTypes = blocks
    .slice(0, 16)
    .map((b) => (b && typeof b.type === "string" ? redact(b.type, cfg.apiKey).slice(0, 64) : ""))
    .filter(Boolean);
  if (index < 0) {
    return {
      id: "B1",
      status: "no_thinking",
      surface,
      httpStatus: first.status,
      contentTypes,
      message: "响应没有 thinking 块；可能是请求未触发，也可能是中转层剥离",
    };
  }
  const block = blocks[index];
  const sigField = block.type === "redacted_thinking" ? "data" : "signature";
  const signature = typeof block[sigField] === "string" ? block[sigField] : "";
  if (!signature) {
    return {
      id: "B1",
      status: "signature_missing",
      surface,
      httpStatus: first.status,
      contentTypes,
      signatureLength: 0,
      message: "thinking 块没有签名",
    };
  }
  if (signature.length < 16) {
    return {
      id: "B1",
      status: "signature_short",
      surface,
      httpStatus: first.status,
      contentTypes,
      signatureLength: signature.length,
      message: "thinking 签名短于正常长度",
    };
  }

  const validReplay = await replay(signal, client, cfg.model, blocks, index, false, thinking);
  const tamperedReplay = await replay(signal, client, cfg.model, blocks, index, true, thinking);
  const validStatus = validReplay.status;
  const tamperedStatus = tamperedReplay.status;
  let status = "unknown";
  let droppedNote = "";

  if (validStatus === "accepted" && tamperedStatus === "rejected") {
    status = "native_signal";
  } else if (validStatus === "accepted" && tamperedStatus === "accepted") {
    droppedNote = redact(validReplay.dropped || tamperedReplay.dropped || "", cfg.apiKey).slice(0, 300);
    if (!droppedNote) {
      const control = await replayWithoutThinking(signal, client, cfg.model, blocks, thinking);
      if (
        control &&
        control.status === "accepted" &&
        typeof control.usage === "number" &&
        validReplay.usage === control.usage &&
        tamperedReplay.usage === control.usage
      ) {
        droppedNote = `重放 usage=${control.usage} 与去掉 thinking 的控制组相同`;
      }
    }
    status = droppedNote ? "block_dropped" : "tamper_accepted";
  } else if (validStatus === "accepted" && tamperedStatus === "rejected_other") {
    status = "tamper_rejected_unclear";
  } else if (validStatus !== "accepted") {
    status = `replay_${validStatus}`;
  }

  const out = {
    id: "B1",
    status,
    surface,
    httpStatus: first.status,
    contentTypes,
    signatureLength: signature.length,
    validReplay,
    tamperedReplay,
  };
  if (droppedNote) out.droppedNote = droppedNote;
  if (status === "native_signal") out.message = "有效重放成功，篡改签名后被拒绝";
  else if (status === "tamper_accepted") out.message = "篡改 thinking 签名后请求仍然成功";
  else if (status === "block_dropped") {
    out.message = droppedNote
      ? `重放成功但 thinking 块疑似被丢弃，不能算篡改被接受（${droppedNote}）`
      : "重放成功但 thinking 块疑似被丢弃，不能算篡改被接受";
  } else if (status === "tamper_rejected_unclear") {
    out.message = "篡改后被拒绝，但错误信息未指向签名校验";
  } else {
    out.message = "无法完成有效的签名重放对照";
  }
  return out;
}

async function countForModel(signal, client, model) {
  const result = await client.countTokens(signal, {
    model,
    messages: [{ role: "user", content: TOKEN_TEXT }],
  });
  return {
    ok: result.ok,
    status: result.status,
    message: result.message,
    count: usageInputTokens(result),
  };
}

async function probeC1(signal, client, cfg) {
  const counted = await countForModel(signal, client, cfg.model);
  if (!counted.ok) {
    return {
      id: "C1",
      status: counted.status === 404 || counted.status === 405 ? "unsupported" : "error",
      httpStatus: counted.status,
      message: counted.message,
    };
  }
  if (counted.count === null || counted.count <= 0) {
    return {
      id: "C1",
      status: "invalid_count",
      httpStatus: counted.status,
      message: "count_tokens 没有返回有效计数",
    };
  }
  const generated = await client.messages(signal, {
    model: cfg.model,
    max_tokens: 64,
    messages: [{ role: "user", content: TOKEN_TEXT }],
  });
  if (!generated.ok) {
    return {
      id: "C1",
      status: "generation_failed",
      httpStatus: generated.status,
      counted: counted.count,
      message: generated.message,
    };
  }
  const used = usageInputTokens(generated);
  if (used === null || used <= 0) {
    return {
      id: "C1",
      status: "usage_missing",
      httpStatus: generated.status,
      counted: counted.count,
      message: "生成响应没有可用的 usage.input_tokens",
    };
  }
  const diff = used - counted.count;
  const status = diff === 0 ? "match" : diff >= -1 && diff <= 1 ? "near_match" : "mismatch";
  const out = {
    id: "C1",
    status,
    httpStatus: generated.status,
    counted: counted.count,
    used,
    diff,
  };
  if (counted.count !== 0) out.percent = diff / counted.count;
  return out;
}

async function probeC2(signal, client, cfg) {
  if (cfg.model === cfg.comparisonModel) {
    return { id: "C2", status: "skipped", reason: "主模型与对照模型相同" };
  }
  const primary = await countForModel(signal, client, cfg.model);
  const comparison = await countForModel(signal, client, cfg.comparisonModel);
  if (!primary.ok || !comparison.ok) {
    return {
      id: "C2",
      status: primary.ok ? "comparison_unavailable" : "error",
      primary: { ok: primary.ok, status: primary.status, count: primary.count },
      comparison: { ok: comparison.ok, status: comparison.status, count: comparison.count },
      message: primary.ok ? comparison.message : primary.message,
    };
  }
  if (primary.count === null || comparison.count === null || primary.count <= 0 || comparison.count <= 0) {
    return {
      id: "C2",
      status: "invalid_count",
      primary: { count: primary.count },
      comparison: { count: comparison.count },
      message: "两个模型没有返回有效计数",
    };
  }
  const ratio = primary.count / comparison.count;
  const primaryFamily = tokenizerFamily(cfg.model);
  const comparisonFamily = tokenizerFamily(cfg.comparisonModel);
  const sameFamily = primaryFamily !== "unknown" && primaryFamily === comparisonFamily;
  const bothKnown = primaryFamily !== "unknown" && comparisonFamily !== "unknown";
  let status;
  if (sameFamily) {
    status = Math.abs(ratio - 1) <= 0.03 ? "same_tokenizer" : "differ_other";
  } else if (bothKnown) {
    if (primary.count === comparison.count) status = "identical";
    else if (Math.abs(ratio - 1) <= 0.03) status = "near_identical";
    else if (ratio >= 1.1 && ratio <= 1.6) status = "differ_expected";
    else status = "differ_other";
  } else {
    if (primary.count === comparison.count) status = "identical_unknown";
    else if (Math.abs(ratio - 1) <= 0.03) status = "near_identical_unknown";
    else if (ratio >= 1.1 && ratio <= 1.6) status = "differ_expected";
    else status = "differ_other";
  }
  return {
    id: "C2",
    status,
    primary: { model: cfg.model, count: primary.count, family: primaryFamily },
    comparison: { model: cfg.comparisonModel, count: comparison.count, family: comparisonFamily },
    ratio,
  };
}

export function buildVerdict(b1, c1, c2) {
  const signals = [];
  const add = (id, kind, weight, detail) => signals.push({ id, kind, weight, detail });
  const b1Status = b1?.status || "";
  const c1Status = c1?.status || "";
  const c2Status = c2?.status || "";
  const b1Message = b1?.message || "";

  if (b1Status === "tamper_accepted") {
    add("B1", "forged", 4, "篡改 thinking 签名后仍返回成功");
  } else if (b1Status === "signature_missing" || b1Status === "signature_short") {
    add("B1", "forged", 2, b1Message || "thinking 签名不可用");
  } else if (b1Status === "no_thinking") {
    add("B1", "info", 0, b1Message.trim() ? b1Message : "响应没有 thinking 块，无法验签");
  } else if (b1Status === "block_dropped") {
    add("B1", "info", 0, b1Message.trim() ? b1Message : "thinking 块疑似被中转层丢弃，无法验签");
  } else if (b1Status === "thinking_unsupported") {
    add("B1", "info", 0, b1Message.trim() ? b1Message : "目标拒绝 thinking 配置，无法验签");
  } else if (b1Status === "native_signal") {
    add("B1", "native", 4, "有效签名重放成功，篡改签名被拒绝");
  }

  if (c1Status === "mismatch") {
    const pct = typeof c1?.percent === "number" ? (c1.percent * 100).toFixed(1) : "0.0";
    add("C1", "forged", 3, `count_tokens=${c1?.counted ?? "?"}，usage.input_tokens=${c1?.used ?? "?"}，差 ${c1?.diff ?? "?"}（${pct}%）`);
  } else if (c1Status === "match") {
    add("C1", "native", 1, `count_tokens 与 usage.input_tokens 一致（${c1?.counted ?? "?"}）`);
  }

  if (c2Status === "identical") {
    add("C2", "forged", 2, `两个不同代模型的 token 计数完全相同（${c2?.primary?.count ?? "?"}）`);
  } else if (c2Status === "near_identical") {
    const pct = typeof c2?.ratio === "number" ? `${(Math.abs(c2.ratio - 1) * 100).toFixed(1)}%` : "0.0%";
    add("C2", "forged", 1, `两个不同代模型的 token 计数仅差 ${pct}`);
  } else if (c2Status === "same_tokenizer") {
    add("C2", "info", 0, `两个模型属于同代 tokenizer，计数相同是预期行为（${c2?.primary?.count ?? "?"}）`);
  } else if (c2Status === "identical_unknown" || c2Status === "near_identical_unknown") {
    add("C2", "info", 0, "模型世代未知，计数相同不足以作为伪造证据");
  }

  let forgedScore = 0;
  let nativeScore = 0;
  let forgedCount = 0;
  for (const s of signals) {
    if (s.kind === "forged") {
      forgedScore += s.weight;
      forgedCount += 1;
    } else if (s.kind === "native") {
      nativeScore += s.weight;
    }
  }

  const verdict = (code, label, confidence) => ({
    code,
    label,
    confidence,
    forgedScore,
    nativeScore,
    signals,
    caveat: VERDICT_CAVEAT,
  });

  if (b1Status === "auth_error") return verdict("auth_error", "检测失败：认证被拒绝", "low");
  if (b1Status === "endpoint_not_found") return verdict("endpoint_not_found", "检测失败：接口路径或模型不存在", "low");
  if (b1Status === "network_error" || b1Status === "aborted") return verdict("network_error", "检测失败：网络不可达或已中止", "low");
  if (b1Status === "unsupported_surface") return verdict("unsupported_surface", "无法检测：目标不是 Anthropic Messages API", "low");

  if (
    b1Status === "tamper_accepted" &&
    c1Status === "mismatch" &&
    forgedScore >= 7 &&
    forgedCount >= 2 &&
    forgedScore >= nativeScore + 2
  ) {
    return verdict("likely_forged", "该中转站极大概率伪造了模型", forgedScore >= 9 ? "high" : "medium");
  }
  if (forgedScore >= 3 && forgedScore > nativeScore) {
    return verdict("suspicious", "该中转站疑似非原生或翻译层，但是否伪造模型证据不足", "medium");
  }
  if (
    b1Status === "native_signal" &&
    c1Status === "match" &&
    (c2Status === "differ_expected" || c2Status === "same_tokenizer" || c2Status === "skipped") &&
    forgedScore === 0
  ) {
    return verdict("native_consistent", "未发现伪造证据：行为与原生 Claude 一致", "medium");
  }
  return verdict("inconclusive", "证据不足，无法判断", "low");
}

export function createRelayManager({ configDir = resolveMagpieConfigDir(), fetchImpl = globalThis.fetch } = {}) {
  const storePath = path.join(configDir, "relay-probe.json");
  let state = {
    status: "idle",
    report: null,
    error: "",
  };
  let activeRun = null;

  function loadStored() {
    return readJSONSafe(storePath, {}) || {};
  }

  function snapshot() {
    return {
      status: state.status,
      report: state.report,
      error: state.error,
    };
  }

  function view() {
    const stored = loadStored();
    return {
      config: {
        baseUrl: stored.baseUrl ? publicBaseURL(stored.baseUrl) : "",
        baseUrlRaw: stored.baseUrl || "",
        model: stored.model || DEFAULT_MODEL,
        comparisonModel: stored.comparisonModel || COMPARISON_MODEL,
        authMode: stored.authMode || "auto",
        apiVersion: stored.apiVersion || DEFAULT_API_VERSION,
        timeoutMs: stored.timeoutMs || 0,
        keyHint: stored.keyHint || maskKeyHint(stored.apiKey),
        hasKey: Boolean(stored.apiKey),
      },
      state: snapshot(),
    };
  }

  function save(params = {}) {
    const stored = { ...loadStored() };
    if (typeof params.baseUrl === "string") stored.baseUrl = params.baseUrl;
    if (typeof params.model === "string") stored.model = params.model;
    if (typeof params.comparisonModel === "string") stored.comparisonModel = params.comparisonModel;
    if (typeof params.authMode === "string") stored.authMode = params.authMode;
    if (typeof params.apiVersion === "string") stored.apiVersion = params.apiVersion;
    if (params.timeoutMs !== undefined) stored.timeoutMs = Number(params.timeoutMs) || 0;

    if (String(stored.baseUrl || "").trim()) {
      stored.baseUrl = normalizeBaseURL(stored.baseUrl);
    } else {
      stored.baseUrl = "";
    }
    stored.model = validateModel(stored.model, DEFAULT_MODEL);
    stored.comparisonModel = validateModel(stored.comparisonModel, COMPARISON_MODEL);
    stored.authMode = validateAuthMode(stored.authMode);
    stored.apiVersion = validateApiVersion(stored.apiVersion);
    if (stored.timeoutMs) normalizeTimeoutMs(stored.timeoutMs);

    if (typeof params.apiKey === "string" && params.apiKey.trim()) {
      const trimmed = params.apiKey.trim();
      if (trimmed.length > 8192 || /[\r\n\0]/.test(trimmed)) {
        throw new RelayError("KEY_INVALID", "API Key 格式无效");
      }
      stored.apiKey = trimmed;
      stored.keyHint = maskKeyHint(trimmed);
    }
    writeJSONAtomic(storePath, stored);
    return view();
  }

  async function executeProbe(run) {
    try {
      const client = new RelayClient(run.cfg, fetchImpl);
      const b1 = await probeB1(run.controller.signal, client, run.cfg);
      if (run.controller.signal.aborted) return;
      const c1 = await probeC1(run.controller.signal, client, run.cfg);
      if (run.controller.signal.aborted) return;
      const c2 = await probeC2(run.controller.signal, client, run.cfg);
      if (run.controller.signal.aborted) return;
      const verdict = buildVerdict(b1, c1, c2);
      if (activeRun !== run) return;
      state = {
        status: "done",
        error: "",
        report: {
          ranAt: new Date().toISOString(),
          baseUrl: run.cfg.baseUrl,
          model: run.cfg.model,
          comparisonModel: run.cfg.comparisonModel,
          authMode: client.preferred,
          apiVersion: client.version,
          B1: b1,
          C1: c1,
          C2: c2,
          verdict,
        },
      };
    } catch (error) {
      if (activeRun !== run) return;
      if (run.controller.signal.aborted) {
        state = { ...state, status: "stopped", error: "" };
      } else {
        state = { ...state, status: "error", error: redact(error?.message || error, run.cfg.apiKey) };
      }
    } finally {
      if (activeRun === run) activeRun = null;
    }
  }

  function start() {
    if (activeRun) {
      throw new RelayError("ALREADY_RUNNING", "探测正在运行中");
    }
    const stored = loadStored();
    const apiKey = String(stored.apiKey || "").trim();
    if (!apiKey) {
      throw new RelayError("KEY_REQUIRED", "请先填写 API Key");
    }
    const cfg = {
      baseUrl: normalizeBaseURL(stored.baseUrl),
      apiKey,
      model: validateModel(stored.model, DEFAULT_MODEL),
      comparisonModel: validateModel(stored.comparisonModel, COMPARISON_MODEL),
      authMode: validateAuthMode(stored.authMode),
      apiVersion: validateApiVersion(stored.apiVersion),
      timeoutMs: normalizeTimeoutMs(stored.timeoutMs),
    };
    const controller = new AbortController();
    const run = { cfg, controller };
    activeRun = run;
    state = { ...state, status: "running", error: "" };
    run.promise = executeProbe(run);
    return snapshot();
  }

  function stop() {
    if (activeRun) {
      activeRun.controller.abort(new Error("stopped"));
      activeRun = null;
    }
    state = { ...state, status: "stopped", error: "" };
    return snapshot();
  }

  function status() {
    return snapshot();
  }

  return { view, save, start, status, stop };
}
