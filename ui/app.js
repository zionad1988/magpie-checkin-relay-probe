import { createRelayPage } from "./relay-ui.js";

const V = globalThis.CheckinView;
const $ = (id) => document.getElementById(id);

const qs = new URLSearchParams(location.search);
let lang = qs.get("lang") || navigator.language || "zh";
let themeMode = qs.get("theme") || "";
const opts = { collapsed: qs.get("collapsed") !== "0" };

function applyThemeTokens({ dark, theme, tokens, lang: nextLang } = {}) {
  const resolved = typeof dark === "boolean" ? (dark ? "dark" : "light") : (theme || "");
  if (resolved) {
    themeMode = resolved;
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
  }
  if (tokens && typeof tokens === "object") {
    for (const [k, v] of Object.entries(tokens)) {
      if (typeof v === "string" && v.trim()) {
        document.documentElement.style.setProperty(`--magpie-${k}`, v.trim());
      }
    }
  }
  if (typeof nextLang === "string" && nextLang) {
    lang = nextLang;
  }
}

function initThemeFromURL() {
  let tokens = null;
  const raw = qs.get("tokens");
  if (raw) {
    try {
      tokens = JSON.parse(decodeURIComponent(escape(atob(raw))));
    } catch {
      tokens = null;
    }
  }
  applyThemeTokens({ theme: themeMode, tokens, lang });
}

initThemeFromURL();

async function requestJSON(path, method = "GET", body = undefined) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    if (data?.code) err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

// ── Tabs (single-document switching, zero nested iframes) ──────────────────
const TABS = ["checkin", "relay"];
let relayMounted = false;
let relayPage = null;

function showTab(name) {
  for (const each of TABS) {
    const tab = $(`tab-${each}`);
    const pane = $(`pane-${each}`);
    const on = each === name;
    if (tab) {
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    if (pane) pane.hidden = !on;
  }
  if (name === "relay" && !relayMounted && relayPage) {
    relayMounted = true;
    void relayPage.mount();
  }
  try {
    history.replaceState(null, "", `#${name}`);
  } catch {
    /* ignore in sandbox */
  }
}

// ── Check-in panel ────────────────────────────────────────────────────────
const checkinState = {
  data: null,
  busy: false,
  refreshing: false,
  open: new Set(),
  seeded: false,
};

function ciFailure(error) {
  const errEl = $("ci-error");
  errEl.hidden = false;
  errEl.textContent = `${V.text(lang).failed}: ${error.message}`;
}

function row(tag, cls, textNode) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (textNode != null) node.textContent = textNode;
  return node;
}

function switchFor(on, onChange) {
  const t = V.text(lang);
  const box = row("div", "seg");
  for (const [value, label] of [[false, t.switchOff], [true, t.switchOn]]) {
    const button = row("button", value === on ? "sel" : "", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(value === on));
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (value === on) return;
      try {
        await onChange(value);
      } catch (error) {
        ciFailure(error);
      }
    });
    box.append(button);
  }
  return box;
}

const PALETTE = ["#3b82f6", "#8b5cf6", "#ec4899", "#f59e0b", "#10b981", "#06b6d4", "#ef4444", "#6366f1"];
function paletteColor(id) {
  let hash = 0;
  for (const ch of String(id)) hash = (hash * 31 + ch.codePointAt(0)) % 100000;
  return PALETTE[hash % PALETTE.length];
}
const isDarkTheme = () =>
  themeMode === "dark" ||
  (!themeMode && Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches));

const LOGO_SCALE = {
  raccoon: 1.05, autoclaw: 1, autoclaw_cn: 1, cline: 1.15, codearts: 1.05, kiro: 1, "kiro-color": 1,
  loomy: 1.25, "loomy-plugin": 1.25, minimax: 1, "minimax-code": 1,
  "zen-free": 1.15, opencode: 1.15, qoder: 1.05, trae: 1, "trae-cn": 1,
  workbuddy: 1.05, mimo: 1.2, mimocode: 1.2, zcode: 1,
};

function logoSources(id) {
  const bases = isDarkTheme() ? [`${id}-dark`, String(id)] : [String(id)];
  const list = [];
  for (const base of bases) for (const ext of ["svg", "png", "webp"]) list.push(`${base}.${ext}`);
  return list;
}

function logo(id, name) {
  const box = row("span", "vlogo");
  const initial = String(name || id).trim().charAt(0).toUpperCase();
  const fallback = () => {
    box.textContent = initial;
    box.style.background = paletteColor(id);
  };
  box.setAttribute("aria-hidden", "true");
  fallback();
  const img = document.createElement("img");
  img.alt = "";
  img.decoding = "async";
  const sources = logoSources(id);
  let next = 0;
  const tryNext = () => {
    if (next >= sources.length) {
      fallback();
      return;
    }
    img.src = `logos/${encodeURIComponent(sources[next++])}`;
  };
  img.addEventListener("load", () => {
    box.textContent = "";
    box.style.background = "none";
    img.style.transform = `scale(${LOGO_SCALE[String(id)] ?? 1})`;
    box.append(img);
  });
  img.addEventListener("error", tryNext);
  tryNext();
  return box;
}

function paintCheckin() {
  const t = V.text(lang);
  document.querySelectorAll("#pane-checkin [data-t]").forEach((e) => {
    e.textContent = t[e.dataset.t];
  });
  const data = checkinState.data;
  const groups = V.vendorGroups(data || {}, lang);
  const totals = V.totals(groups);
  if (!checkinState.seeded && groups.length) {
    for (const id of V.openIds(groups, opts)) checkinState.open.add(id);
    checkinState.seeded = true;
  }
  $("ci-total").textContent = groups.length
    ? `${t.total.replace("{done}", totals.done).replace("{all}", totals.all)} · ${V.creditNote(totals.credit, totals.unknown, lang, t.points)}`
    : "";
  const fresh = V.freshness(data || {}, lang);
  const freshEl = $("ci-freshness");
  if (fresh) {
    freshEl.hidden = false;
    freshEl.textContent = fresh;
  } else {
    freshEl.hidden = true;
    freshEl.textContent = "";
  }
  $("ci-empty").hidden = groups.length > 0;
  $("ci-run").disabled = checkinState.busy || !groups.length;
  $("ci-run").textContent = checkinState.busy ? t.running : t.run;
  $("ci-refresh").disabled = checkinState.refreshing || !groups.length;
  $("ci-refresh").textContent = checkinState.refreshing ? t.refreshing : t.refresh;
  $("ci-refresh").classList.toggle("busy", checkinState.refreshing);
  $("ci-refresh").setAttribute("aria-busy", String(checkinState.refreshing));

  const cards = groups.map((group) => {
    const open = checkinState.open.has(group.id);
    const card = row("section", "vendor");
    const head = row("div", "vhead");
    head.setAttribute("role", "button");
    head.setAttribute("tabindex", "0");
    head.setAttribute("aria-expanded", String(open));
    head.setAttribute("aria-label", `${group.name} · ${open ? t.collapse : t.expand}`);
    head.append(logo(group.id, group.name));
    head.append(row("span", "vcaret", open ? "▾" : "▸"));
    head.append(row("div", "vname", group.name));
    head.append(row("div", "vmeta", `${t.accounts.replace("{n}", group.total)} · ${group.done}/${group.total} · ${V.creditNote(group.credit, group.unknown, lang, t.credits)}`));
    head.append(switchFor(group.on, async (on) => {
      checkinState.data = await requestJSON("api/checkin/set-provider", "POST", { provider: group.id, on });
      paintCheckin();
    }));
    card.append(head);

    const body = row("div", "list");
    body.hidden = !open;
    for (const account of group.accounts) {
      const line = row("div", "acc");
      const who = row("div", "who");
      who.append(row("div", "user", account.user || account.key));
      who.append(row("div", "sub" + (account.status.bad ? " bad" : ""), account.status.text));
      const tail = row("div", "tail");
      if (account.credit !== null) {
        tail.append(row("span", "credit", `+${account.credit}`));
      } else if (account.estimate !== null) {
        const guess = row("span", "credit est", `≈+${account.estimate}`);
        guess.title = t.estimateHint;
        tail.append(guess);
      } else if (account.status.key === "claimed" || account.status.key === "done") {
        tail.append(row("span", "credit unknown", t.unknown));
      }
      tail.append(switchFor(account.on, async (on) => {
        checkinState.data = await requestJSON("api/checkin/set-account", "POST", { key: account.key, on });
        paintCheckin();
      }));
      line.append(who, tail);
      body.append(line);
    }
    card.append(body);
    const flip = () => {
      if (checkinState.open.has(group.id)) checkinState.open.delete(group.id);
      else checkinState.open.add(group.id);
      paintCheckin();
    };
    head.addEventListener("click", (event) => {
      if (event.target.closest(".seg")) return;
      flip();
    });
    head.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        flip();
      }
    });
    return card;
  });
  $("ci-vendors").replaceChildren(...cards);
}

async function loadCheckin() {
  try {
    checkinState.data = await requestJSON("api/checkin/state");
    $("ci-error").hidden = true;
    $("ci-notice").hidden = true;
    paintCheckin();
  } catch (error) {
    ciFailure(error);
  }
}

function wire() {
  for (const name of TABS) {
    const tab = $(`tab-${name}`);
    if (!tab) continue;
    tab.addEventListener("click", () => showTab(name));
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const at = TABS.indexOf(name);
      const step = event.key === "ArrowRight" ? 1 : -1;
      const next = TABS[(at + step + TABS.length) % TABS.length];
      showTab(next);
      $(`tab-${next}`)?.focus();
    });
  }

  $("ci-run").addEventListener("click", async () => {
    if (checkinState.busy) return;
    checkinState.busy = true;
    paintCheckin();
    try {
      const res = await requestJSON("api/checkin/run", "POST", {});
      if (res?.state) checkinState.data = res.state;
      else await loadCheckin();
      $("ci-error").hidden = true;
    } catch (error) {
      ciFailure(error);
    }
    checkinState.busy = false;
    paintCheckin();
  });

  $("ci-refresh").addEventListener("click", async () => {
    if (checkinState.refreshing) return;
    checkinState.refreshing = true;
    paintCheckin();
    const started = Date.now();
    try {
      checkinState.data = await requestJSON("api/checkin/refresh", "POST", {});
      $("ci-error").hidden = true;
    } catch (error) {
      ciFailure(error);
    }
    const waited = Date.now() - started;
    if (waited < 600) await new Promise((done) => setTimeout(done, 600 - waited));
    checkinState.refreshing = false;
    paintCheckin();
  });

  relayPage = createRelayPage({
    api: {
      view: () => requestJSON("api/relay/view"),
      save: (payload) => requestJSON("api/relay/save", "POST", payload),
      start: () => requestJSON("api/relay/start", "POST", {}),
      status: () => requestJSON("api/relay/status"),
      stop: () => requestJSON("api/relay/stop", "POST", {}),
    },
    doc: document,
  });

  window.addEventListener("message", (ev) => {
    if (ev.source !== window.parent || !ev.data || typeof ev.data !== "object") return;
    if (ev.data.magpie === 1 && ev.data.event === "theme") {
      applyThemeTokens(ev.data.data || {});
      paintCheckin();
    }
  });

  const hash = String(location.hash || "").replace(/^#/, "");
  if (TABS.includes(hash) && hash !== "checkin") {
    showTab(hash);
  }

  void loadCheckin();
  setInterval(() => void loadCheckin(), 60_000);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", wire);
} else {
  wire();
}
