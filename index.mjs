import { startServer } from "./lib/server.mjs";

const DEFAULT_PORT = 3489;
const INITIAL_ATTEMPTS = 25;
const INITIAL_DELAY_MS = 200;
const BACKGROUND_DELAY_MS = 1000;

const startedByPort = new Map();

function pickPort(options) {
  const n = Number(options?.port);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createHandoverStarter({
  starter = startServer,
  initialAttempts = INITIAL_ATTEMPTS,
  initialDelayMs = INITIAL_DELAY_MS,
  backgroundDelayMs = BACKGROUND_DELAY_MS,
  log = console.log,
  warn = console.error,
  attachShutdown = true,
} = {}) {
  let closed = false;
  let activeInfo = null;
  let bgTimer = null;

  function stopAll() {
    closed = true;
    if (bgTimer) {
      clearTimeout(bgTimer);
      bgTimer = null;
    }
    const current = activeInfo;
    activeInfo = null;
    if (current && typeof current.close === "function") {
      void current.close().catch(() => {});
    }
  }

  if (attachShutdown && typeof process !== "undefined") {
    process.stdin?.once?.("end", stopAll);
    process.stdin?.once?.("close", stopAll);
    process.once("SIGINT", stopAll);
    process.once("SIGTERM", stopAll);
    process.once("beforeExit", stopAll);
  }

  function scheduleBackgroundTakeover(port) {
    if (closed || activeInfo || bgTimer) return;
    bgTimer = setTimeout(async () => {
      bgTimer = null;
      if (closed || activeInfo) return;
      try {
        const info = await starter({ port });
        if (closed) {
          await info?.close?.().catch(() => {});
          return;
        }
        activeInfo = info;
        log(`[magpie-checkin-relay-probe] listening on http://127.0.0.1:${info.port}`);
      } catch (error) {
        if (error?.code === "EADDRINUSE") {
          scheduleBackgroundTakeover(port);
        } else {
          warn("[magpie-checkin-relay-probe] background start error:", error?.message || error);
        }
      }
    }, backgroundDelayMs);
  }

  async function startWithHandover(port) {
    let loggedWait = false;
    for (let attempt = 0; attempt < initialAttempts && !closed; attempt += 1) {
      try {
        const info = await starter({ port });
        if (closed) {
          await info?.close?.().catch(() => {});
          return null;
        }
        activeInfo = info;
        log(`[magpie-checkin-relay-probe] listening on http://127.0.0.1:${info.port}`);
        return info;
      } catch (error) {
        if (error?.code !== "EADDRINUSE") {
          warn("[magpie-checkin-relay-probe] server start error:", error?.message || error);
          return null;
        }
        if (!loggedWait) {
          loggedWait = true;
          log(`[magpie-checkin-relay-probe] port ${port} in use by retiring host, waiting for handover...`);
        }
        await delay(initialDelayMs);
      }
    }
    if (!closed && !activeInfo) {
      scheduleBackgroundTakeover(port);
    }
    return null;
  }

  return { startWithHandover, stopAll, isListening: () => Boolean(activeInfo) };
}

function ensureStarted(options) {
  if (process.env.MAGPIE_CRP_CHILD === "1") {
    return Promise.resolve(null);
  }
  const port = pickPort(options);
  if (startedByPort.has(port)) {
    return startedByPort.get(port);
  }
  const handover = createHandoverStarter();
  const promise = handover.startWithHandover(port);
  startedByPort.set(port, promise);
  return promise;
}

export default {
  id: "magpie-checkin-relay-probe",
  server: async (_input, options) => {
    await ensureStarted(options);
    return {};
  },
};
