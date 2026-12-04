import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const BUILTIN_PREF = {
  workbuddy: "workbuddyCheckin",
  "trae-cn": "traeCheckin",
  "minimax-code": "minimaxCheckin",
  "minimax-code-global": "minimaxCheckin",
  qoder: "qoderCheckin",
  "qoder-cn": "qoderCheckin",
};

const BUILTIN_NAMES = {
  workbuddy: "WorkBuddy",
  "trae-cn": "Trae CN",
  "minimax-code": "MiniMax Code",
  "minimax-code-global": "MiniMax Code (Global)",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
};

const LEDGER_FILES = [
  "workbuddy-checkin.json",
  "trae-checkin.json",
  "minimax-checkin.json",
  "qoder-checkin.json",
  "plugin-checkin.json",
];

export function resolveMagpieConfigDir(env = process.env, homeDir = os.homedir()) {
  if (env.MAGPIE_CONFIG_DIR && env.MAGPIE_CONFIG_DIR.trim()) {
    return env.MAGPIE_CONFIG_DIR.trim();
  }
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) {
    return path.join(env.XDG_CONFIG_HOME.trim(), "magpie");
  }
  return path.join(homeDir, ".config", "magpie");
}

export function beijingDay(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

function localDayString(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function readJSONSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJSONAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = JSON.stringify(value, null, 2) + "\n";
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function estimateRefills(accts, now = new Date()) {
  if (!accts || typeof accts !== "object") return null;
  const today = localDayString(now);
  const yDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterday = localDayString(yDate);
  const out = {};
  for (const [key, acct] of Object.entries(accts)) {
    if (!acct || typeof acct !== "object" || !acct.days || typeof acct.days !== "object") continue;
    const usedToday = acct.days[today];
    const usedBefore = acct.days[yesterday];
    if (typeof usedToday !== "number" || typeof usedBefore !== "number") continue;
    const refill = usedBefore - usedToday;
    if (!(refill > 0)) continue;
    if (typeof acct.since === "string" && acct.since && acct.since > yesterday) continue;
    const sep = key.indexOf("|");
    const providerID = sep > 0 ? key.slice(0, sep) : key;
    if (!providerID) continue;
    out[providerID] = (out[providerID] || 0) + refill;
  }
  return Object.keys(out).length ? out : null;
}

function pluginCheckinOn(settings, id) {
  const own = settings?.pluginCheckins && Object.hasOwn(settings.pluginCheckins, id)
    ? settings.pluginCheckins[id]
    : undefined;
  if (own !== undefined) return Boolean(own);
  const inheritedKey = Object.hasOwn(BUILTIN_PREF, id) ? BUILTIN_PREF[id] : "";
  return inheritedKey ? Boolean(settings?.[inheritedKey]) : false;
}

function vendorOfKey(key) {
  const idx = String(key || "").indexOf("|");
  return idx > 0 ? key.slice(0, idx) : "";
}

function normalizeAuthAccounts(providerId, authMap) {
  if (!authMap || typeof authMap !== "object") return [];
  const out = [];
  for (const [authKey, entry] of Object.entries(authMap)) {
    if (authKey !== providerId && !authKey.startsWith(`${providerId}#`)) continue;
    if (!entry || typeof entry !== "object") continue;
    out.push({
      key: authKey,
      accountId: entry.accountId || entry.username || authKey,
    });
  }
  return out;
}

export function getCheckinState({ configDir = resolveMagpieConfigDir(), now = new Date() } = {}) {
  const settings = readJSONSafe(path.join(configDir, "settings.json"), {});
  const pluginsList = readJSONSafe(path.join(configDir, "plugins.json"), { plugins: [] });
  const pluginProviders = readJSONSafe(path.join(configDir, "plugin-providers.json"), []);
  const pluginAuth = readJSONSafe(path.join(configDir, "plugin-auth.json"), {});
  const creditsDaily = readJSONSafe(path.join(configDir, "credits-daily.json"), null);

  const offSpecs = new Set(
    (Array.isArray(pluginsList?.plugins) ? pluginsList.plugins : [])
      .filter((e) => e && e.off && e.spec)
      .map((e) => e.spec),
  );
  const offAccounts = new Set(Array.isArray(settings?.checkinOff) ? settings.checkinOff : []);

  const providersById = new Map();
  const accountsByKey = new Map();

  for (const pp of Array.isArray(pluginProviders) ? pluginProviders : []) {
    if (!pp || !pp.id || !pp.checkin) continue;
    if (pp.spec && offSpecs.has(pp.spec)) continue;
    const id = String(pp.id);
    providersById.set(id, {
      id,
      name: pp.name || BUILTIN_NAMES[id] || id,
      on: pluginCheckinOn(settings, id),
      collector: "plugin",
    });

    const listed = Array.isArray(pp.accounts) ? pp.accounts : [];
    const seenAuthKeys = new Set();
    const allRaw = [...listed];
    for (const extra of normalizeAuthAccounts(id, pluginAuth)) {
      if (!listed.some((a) => a && a.key === extra.key)) {
        allRaw.push(extra);
      }
    }
    const vendorAccounts = [];
    for (const acct of allRaw) {
      if (!acct || !acct.key || seenAuthKeys.has(acct.key)) continue;
      seenAuthKeys.add(acct.key);
      const compositeKey = `${id}|${acct.key}`;
      const user = String(acct.accountId || acct.user || acct.key);
      vendorAccounts.push({
        key: compositeKey,
        user,
        on: !offAccounts.has(compositeKey),
        by: id,
      });
    }
    vendorAccounts.sort((a, b) => a.user.localeCompare(b.user));
    for (const a of vendorAccounts) {
      accountsByKey.set(a.key, a);
    }
  }

  const day = beijingDay(now);
  const today = {};
  for (const file of LEDGER_FILES) {
    const ledger = readJSONSafe(path.join(configDir, file), null);
    if (!ledger || typeof ledger !== "object") continue;
    for (const [key, entry] of Object.entries(ledger)) {
      if (!entry || typeof entry !== "object" || entry.day !== day) continue;
      today[key] = entry;
    }
  }

  const accounts = [...accountsByKey.values()];
  const providers = [];
  const seenVendor = new Set();
  const vendorCounts = {};

  for (const a of accounts) {
    vendorCounts[a.by] = (vendorCounts[a.by] || 0) + 1;
  }

  const credits = {};
  const dailyCredits = {};

  for (const a of accounts) {
    if (!seenVendor.has(a.by)) {
      seenVendor.add(a.by);
      const p = providersById.get(a.by) || {
        id: a.by,
        name: BUILTIN_NAMES[a.by] || a.by,
        on: pluginCheckinOn(settings, a.by),
        collector: Object.hasOwn(BUILTIN_NAMES, a.by) ? "ledger" : "none",
      };
      providers.push(p);
    }
    const entry = today[a.key];
    if (entry) {
      if (typeof entry.credit === "number" && entry.credit > 0) {
        credits[a.key] = entry.credit;
        dailyCredits[a.key] = entry.credit;
      } else if (entry.outcome === "claimed" || entry.outcome === "done") {
        credits[a.key] = 100;
      }
    }
  }

  const out = {
    providers,
    accounts,
    today,
    credits,
    dailyCredits,
    refreshedAt: now.toISOString(),
    source: "ledger",
  };

  const refills = estimateRefills(creditsDaily, now);
  if (refills) {
    const byVendor = {};
    for (const [k, v] of Object.entries(refills)) {
      const normalized = !providersById.has(k) && providersById.has(k.replace(/-plugin$/, ""))
        ? k.replace(/-plugin$/, "")
        : k;
      byVendor[normalized] = (byVendor[normalized] || 0) + v;
    }
    const estimate = {};
    for (const a of accounts) {
      if (vendorCounts[a.by] !== 1) continue;
      if (typeof byVendor[a.by] === "number" && byVendor[a.by] > 0) {
        estimate[a.key] = byVendor[a.by];
      }
    }
    if (Object.keys(estimate).length) {
      out.creditEstimate = estimate;
    }
  }

  return out;
}

export function setProviderCheckin({ configDir = resolveMagpieConfigDir(), provider, on }) {
  const id = String(provider || "").trim();
  if (!id) {
    const err = new Error("缺少厂商 id");
    err.code = "PROVIDER_REQUIRED";
    err.status = 400;
    throw err;
  }
  const settingsPath = path.join(configDir, "settings.json");
  const settings = readJSONSafe(settingsPath, {});
  const nextPlugins = { ...(settings.pluginCheckins && typeof settings.pluginCheckins === "object" ? settings.pluginCheckins : {}) };
  nextPlugins[id] = Boolean(on);
  settings.pluginCheckins = nextPlugins;
  writeJSONAtomic(settingsPath, settings);
  return getCheckinState({ configDir });
}

export function setAccountCheckin({ configDir = resolveMagpieConfigDir(), key, on }) {
  const accountKey = String(key || "");
  if (!accountKey) {
    const err = new Error("缺少账号 key");
    err.code = "NO_ACCOUNT";
    err.status = 400;
    throw err;
  }
  if (typeof on !== "boolean") {
    const err = new Error("on 必须是布尔值");
    err.code = "BAD_PARAM";
    err.status = 400;
    throw err;
  }
  const settingsPath = path.join(configDir, "settings.json");
  const settings = readJSONSafe(settingsPath, {});
  const current = Array.isArray(settings.checkinOff) ? settings.checkinOff : [];
  const next = current.filter((item) => item !== accountKey);
  if (!on) next.push(accountKey);
  if (next.length) settings.checkinOff = next;
  else delete settings.checkinOff;
  writeJSONAtomic(settingsPath, settings);
  return getCheckinState({ configDir });
}

export function resolveMagpieCli({ configDir = resolveMagpieConfigDir(), env = process.env } = {}) {
  const candidates = [];
  const addCandidate = (raw) => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return;
    if (/\.exe$/i.test(trimmed)) {
      candidates.push(trimmed.replace(/\.exe$/i, ".com"));
    }
    candidates.push(trimmed);
  };

  addCandidate(env.MAGPIE_EXE);
  try {
    const shortcut = fs.readFileSync(path.join(configDir, "start-menu-shortcut"), "utf8").trim();
    addCandidate(shortcut.split(/\r?\n/)[0]);
  } catch {
    // ignore missing shortcut file
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const pathDirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of ["magpie.com", "magpie.exe", "magpie"]) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return "";
}

export function runCheckin({ configDir = resolveMagpieConfigDir(), cliPath, execImpl = execFile, timeoutMs = 90_000 } = {}) {
  const bin = cliPath || resolveMagpieCli({ configDir });
  if (!bin) {
    const err = new Error("未找到 magpie 可执行文件，无法执行立即签到（可改用 Magpie 主界面操作）");
    err.status = 500;
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    execImpl(
      bin,
      ["accounts", "checkin", "--json"],
      {
        env: { ...process.env, MAGPIE_CRP_CHILD: "1" },
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const text = String(stdout || "").trim();
        let results = null;
        if (text.startsWith("[")) {
          try {
            results = JSON.parse(text);
          } catch {
            results = null;
          }
        }
        // `magpie accounts checkin --json` exits non-zero when at least one account fails,
        // while still emitting valid JSON results and updating plugin-checkin.json.
        if (error && results === null) {
          const msg = String(stderr || error.message || "签到执行失败").trim();
          const wrapped = new Error(msg);
          wrapped.status = 500;
          reject(wrapped);
          return;
        }
        resolve({
          results: results || [],
          state: getCheckinState({ configDir }),
        });
      },
    );
  });
}

export function refreshCheckin({ configDir = resolveMagpieConfigDir() } = {}) {
  return getCheckinState({ configDir });
}
