import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getCheckinState,
  refreshCheckin,
  resolveMagpieConfigDir,
  runCheckin,
  setAccountCheckin,
  setProviderCheckin,
} from "./checkin.mjs";
import { createRelayManager } from "./relay.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(__dirname, "../ui");
const MAX_JSON_BYTES = 64 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function baseHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra,
  };
}

function sendJSON(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, baseHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  }));
  res.end(body);
}

function sendError(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  const payload = { error: String(error?.message || error || "未知错误") };
  if (error?.code) payload.code = String(error.code);
  sendJSON(res, status, payload);
}

async function readJSONBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BYTES) {
      const err = new Error("请求体过大");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("请求体必须是 JSON 对象");
    }
    return parsed;
  } catch (err) {
    const wrapped = new Error(err?.message || "JSON 格式无效");
    wrapped.status = 400;
    throw wrapped;
  }
}

function serveStatic(res, uiDir, pathname, method = "GET") {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const clean = path.normalize(rel);
  if (clean.startsWith("..") || path.isAbsolute(clean)) {
    res.writeHead(404, baseHeaders());
    res.end("Not found");
    return;
  }
  const target = path.resolve(uiDir, clean);
  if (target !== uiDir && !target.startsWith(uiDir + path.sep)) {
    res.writeHead(404, baseHeaders());
    res.end("Not found");
    return;
  }
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    res.writeHead(404, baseHeaders());
    res.end("Not found");
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, baseHeaders());
    res.end("Not found");
    return;
  }
  const ext = path.extname(target).toLowerCase();
  const data = fs.readFileSync(target);
  res.writeHead(200, baseHeaders({
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Content-Length": String(data.length),
    "Cache-Control": "no-cache",
  }));
  res.end(method === "HEAD" ? undefined : data);
}

export function createRequestHandler({
  configDir = resolveMagpieConfigDir(),
  uiDir = DEFAULT_UI_DIR,
  fetchImpl = globalThis.fetch,
  checkinRunner = runCheckin,
} = {}) {
  const relay = createRelayManager({ configDir, fetchImpl });

  return async function handleRequest(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, baseHeaders({ "Cache-Control": "no-store" }));
      res.end();
      return;
    }

    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      sendJSON(res, 400, { error: "URL 无效" });
      return;
    }

    try {
      if (pathname === "/api/ping" && (req.method === "GET" || req.method === "HEAD")) {
        if (req.method === "HEAD") {
          const payload = Buffer.from(JSON.stringify({ ok: true, name: "magpie-checkin-relay-probe" }), "utf8");
          res.writeHead(200, baseHeaders({
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(payload.length),
            "Cache-Control": "no-store",
          }));
          res.end();
          return;
        }
        sendJSON(res, 200, { ok: true, name: "magpie-checkin-relay-probe" });
        return;
      }
      if (pathname === "/api/checkin/state" && req.method === "GET") {
        sendJSON(res, 200, getCheckinState({ configDir }));
        return;
      }
      if (pathname === "/api/checkin/refresh" && req.method === "POST") {
        await readJSONBody(req);
        sendJSON(res, 200, refreshCheckin({ configDir }));
        return;
      }
      if (pathname === "/api/checkin/set-provider" && req.method === "POST") {
        const body = await readJSONBody(req);
        sendJSON(res, 200, setProviderCheckin({ configDir, provider: body.provider, on: body.on }));
        return;
      }
      if (pathname === "/api/checkin/set-account" && req.method === "POST") {
        const body = await readJSONBody(req);
        sendJSON(res, 200, setAccountCheckin({ configDir, key: body.key, on: body.on }));
        return;
      }
      if (pathname === "/api/checkin/run" && req.method === "POST") {
        await readJSONBody(req);
        const result = await checkinRunner({ configDir });
        sendJSON(res, 200, result);
        return;
      }
      if (pathname === "/api/relay/view" && req.method === "GET") {
        sendJSON(res, 200, relay.view());
        return;
      }
      if (pathname === "/api/relay/save" && req.method === "POST") {
        const body = await readJSONBody(req);
        sendJSON(res, 200, relay.save(body));
        return;
      }
      if (pathname === "/api/relay/start" && req.method === "POST") {
        await readJSONBody(req);
        sendJSON(res, 200, relay.start());
        return;
      }
      if (pathname === "/api/relay/status" && req.method === "GET") {
        sendJSON(res, 200, relay.status());
        return;
      }
      if (pathname === "/api/relay/stop" && req.method === "POST") {
        await readJSONBody(req);
        sendJSON(res, 200, relay.stop());
        return;
      }
      if (pathname.startsWith("/api/")) {
        sendJSON(res, 404, { error: "未知接口" });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, baseHeaders());
        res.end("Method not allowed");
        return;
      }
      serveStatic(res, uiDir, pathname, req.method);
    } catch (error) {
      sendError(res, error);
    }
  };
}

export function startServer({ port = 3489, host = "127.0.0.1", ...opts } = {}) {
  const handler = createRequestHandler(opts);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        port: boundPort,
        host,
        server,
        close: () =>
          new Promise((done) => {
            try {
              server.closeAllConnections?.();
            } catch {
              // ignore if unsupported
            }
            server.close(() => done());
          }),
      });
    });
  });
}
