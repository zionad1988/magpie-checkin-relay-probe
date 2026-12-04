// Pure view logic for Check-in panel (preserved from upstream CheckinView so tests work identically).
(() => {
  const TEXT = {
    en: {
      title: "@Fish-under-sea/Check-in", all: "Check every signed-in account in once a day",
      run: "Check in now", running: "Checking in…", refresh: "Re-read credits", refreshing: "Re-reading…",
      expand: "Expand", collapse: "Collapse",
      switchOn: "On", switchOff: "Off",
      vendor: "Vendor", accounts: "{n} accounts", credits: "today",
      claimed: "Checked in today", done: "Checked in today (the vendor had it)",
      ineligible: "Not eligible", inactive: "No check-in event now",
      captcha: "Needs a captcha: check in in its own app",
      pending: "Not checked in yet", off: "Auto check-in is off",
      offAccount: "Left out of the daily check-in", none: "No account signed in yet.",
      failed: "Couldn't read check-ins", needsHost: "Local plugin service is unavailable.",
      hostBusy: "The service is starting; retrying automatically.",
      collectorNone: "No automatic collection",
      streak: "{n}-day streak", total: "{done} of {all} checked in today", points: "points",
      unknown: "not reported", unknownCount: "{n} not reported", estimateHint: "Estimated from the credits panel",
      dataAsOf: "Data as of {time} · {source}", sourceLedger: "ledger", sourceLive: "live",
    },
    zh: {
      title: "@Fish-under-sea/签到", all: "每天替每个已登录账号签到一次",
      run: "立即签到", running: "正在签到…", refresh: "重新读取额度", refreshing: "正在读取…",
      expand: "展开", collapse: "收起",
      switchOn: "开", switchOff: "关",
      vendor: "厂商", accounts: "{n} 个账号", credits: "今日",
      claimed: "今日已签到", done: "今日已签到（厂商侧已完成）",
      ineligible: "不符合签到条件", inactive: "当前没有签到活动",
      captcha: "需要验证码，请在厂商 App 内签到",
      pending: "今日尚未签到", off: "自动签到已关闭",
      offAccount: "不参与每日自动签到", none: "还没有登录的账号。",
      failed: "读取签到状态失败", needsHost: "本地插件服务不可用。",
      hostBusy: "服务正在启动，稍后自动重试",
      collectorNone: "不支持自动采集",
      streak: "连续 {n} 天", total: "今日已签到 {done} / {all}", points: "积分",
      unknown: "未告知", unknownCount: "{n} 项未告知", estimateHint: "按额度面板反推",
      dataAsOf: "数据截至 {time} · {source}", sourceLedger: "台账", sourceLive: "实时",
    },
  };
  const OUTCOMES = ["claimed", "done", "ineligible", "inactive", "captcha"];
  const DAILY_FIXED = { raccoon: 400 };

  function fixedCredit(vendorId, outcome) {
    if (outcome !== "claimed" && outcome !== "done") return null;
    const id = String(vendorId);
    if (!Object.prototype.hasOwnProperty.call(DAILY_FIXED, id)) return null;
    return DAILY_FIXED[id];
  }

  function text(lang) {
    return String(lang || "").toLowerCase().startsWith("zh") ? TEXT.zh : TEXT.en;
  }

  function todayOf(state, key) {
    const entry = (state && state.today && state.today[key]) || null;
    const daily = state && state.dailyCredits;
    const credits = state && state.credits;
    let raw;
    if (daily && Object.prototype.hasOwnProperty.call(daily, key)) raw = daily[key];
    else if (credits && Object.prototype.hasOwnProperty.call(credits, key)) raw = credits[key];
    else if (entry) raw = entry.credit;
    const credit = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    const guessed = state && state.creditEstimate && state.creditEstimate[key];
    const estimate = typeof guessed === "number" && Number.isFinite(guessed) ? guessed : null;
    return { entry, credit, estimate };
  }

  function accountsOf(state, vendor) {
    const all = (state && state.accounts) || [];
    return all.filter((a) => {
      const key = String(a.key || "");
      if (key.startsWith(`${vendor.id}|`)) return true;
      const by = String(a.by || "");
      return by === vendor.id || by === `plugin:${vendor.id}`;
    });
  }

  function status(account, vendor, state, lang) {
    const t = text(lang);
    const { entry, credit, estimate } = todayOf(state, account.key);
    if (!vendor.on) return { key: "off", text: t.off, bad: false, credit: null, estimate: null };
    if (!account.on) return { key: "offAccount", text: t.offAccount, bad: false, credit: null, estimate: null };
    if (vendor.collector === "none" && !entry) {
      return { key: "collectorNone", text: t.collectorNone, bad: false, credit: null, estimate: null };
    }
    if (!entry) return { key: "pending", text: t.pending, bad: false, credit: null, estimate: null };
    const outcome = OUTCOMES.includes(entry.outcome) ? entry.outcome : "pending";
    let line = t[outcome] || t.pending;
    if (entry.outcome === "ineligible" && entry.msg) line = `${line} · ${entry.msg}`;
    if (entry.streak) line = `${line}, ${t.streak.replace("{n}", entry.streak)}`;
    const fixed = fixedCredit(vendor.id, outcome);
    if (fixed !== null) {
      return { key: outcome, text: line, bad: outcome === "ineligible" || outcome === "captcha", credit: fixed, estimate: null };
    }
    return { key: outcome, text: line, bad: outcome === "ineligible" || outcome === "captcha", credit, estimate };
  }

  function vendorGroups(state, lang) {
    const vendors = (state && state.providers) || [];
    const groups = vendors.map((vendor) => {
      const accounts = accountsOf(state, vendor).map((account) => {
        const day = todayOf(state, account.key);
        const line = status(account, vendor, state, lang);
        return { ...account, entry: day.entry, credit: line.credit, estimate: line.estimate, status: line };
      });
      const done = accounts.filter((a) => a.status.key === "claimed" || a.status.key === "done").length;
      const credit = accounts.reduce((sum, a) => sum + (a.credit ?? 0), 0);
      const unknown = accounts.filter((a) => a.credit === null && (a.status.key === "claimed" || a.status.key === "done")).length;
      return { id: vendor.id, name: vendor.name || vendor.id, on: !!vendor.on, accounts, done, credit, unknown, total: accounts.length };
    });
    return groups.filter((g) => g.total > 0);
  }

  function openIds(groups, opts) {
    if (!opts || opts.collapsed !== false) return [];
    return (groups || []).map((group) => group.id);
  }

  function totals(groups) {
    const all = groups.reduce((sum, g) => sum + g.total, 0);
    const done = groups.reduce((sum, g) => sum + g.done, 0);
    const credit = groups.reduce((sum, g) => sum + g.credit, 0);
    const unknown = groups.reduce((sum, g) => sum + g.unknown, 0);
    return { all, done, credit, unknown };
  }

  function creditNote(value, unknown, lang, suffix) {
    const t = text(lang);
    const n = Number(unknown);
    const total = `${value} ${suffix}`;
    if (Number.isFinite(n) && n > 0) {
      const unknownText = t.unknownCount.replace("{n}", n);
      return Number(value) > 0 ? `${total} · ${unknownText}` : unknownText;
    }
    return total;
  }

  function freshness(state, lang) {
    const at = state && state.refreshedAt;
    if (!at) return null;
    const date = at instanceof Date ? at : new Date(at);
    if (Number.isNaN(date.getTime())) return null;
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const t = text(lang);
    const source = state.source === "live" ? t.sourceLive : t.sourceLedger;
    return t.dataAsOf.replace("{time}", `${hh}:${mm}`).replace("{source}", source);
  }

  globalThis.CheckinView = { text, todayOf, accountsOf, status, vendorGroups, totals, openIds, freshness, creditNote };
})();
