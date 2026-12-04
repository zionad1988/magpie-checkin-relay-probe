const POLL_MS = 1500;
const PROBE_LABELS = { B1: "签名重放（B1）", C1: "计数对账（C1）", C2: "跨代 tokenizer（C2）" };

export function createRelayPage({ api, doc, timers, pollMs = POLL_MS }) {
  const el = (id) => doc.getElementById(id);
  const clock = timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };

  const state = {
    loaded: false,
    running: false,
    status: "idle",
    generation: 0,
    report: null,
    error: "",
    timer: null,
    hasKey: false,
  };

  function notice(text) {
    const node = el("rl-notice");
    if (node) node.textContent = text || "";
  }

  function setBusy(busy) {
    state.running = busy;
    const startBtn = el("rl-start");
    const stopBtn = el("rl-stop");
    const saveBtn = el("rl-save");
    if (startBtn) startBtn.disabled = !state.loaded || busy;
    if (saveBtn) saveBtn.disabled = !state.loaded || busy;
    if (stopBtn) stopBtn.disabled = !state.loaded || !busy;
  }

  function fill(config) {
    if (!config) return;
    const fields = {
      "rl-baseUrl": config.baseUrlRaw || config.baseUrl || "",
      "rl-model": config.model || "",
      "rl-comparisonModel": config.comparisonModel || "",
      "rl-authMode": config.authMode || "auto",
      "rl-apiVersion": config.apiVersion || "",
      "rl-timeoutMs": config.timeoutMs ?? "",
    };
    for (const [id, value] of Object.entries(fields)) {
      const node = el(id);
      if (node) node.value = String(value);
    }
    state.hasKey = Boolean(config.hasKey);
    const keyNode = el("rl-keyState");
    if (keyNode) {
      keyNode.textContent = config.hasKey
        ? `已保存 Key：${config.keyHint || "••••"}（留空则沿用）`
        : "还没有保存 Key";
    }
  }

  function readForm() {
    const value = (id) => {
      const node = el(id);
      return node ? String(node.value ?? "").trim() : "";
    };
    const timeoutText = value("rl-timeoutMs");
    return {
      baseUrl: value("rl-baseUrl"),
      apiKey: value("rl-apiKey"),
      model: value("rl-model"),
      comparisonModel: value("rl-comparisonModel"),
      authMode: value("rl-authMode"),
      apiVersion: value("rl-apiVersion"),
      timeoutMs: timeoutText ? Number(timeoutText) : 0,
    };
  }

  function paintReport(report) {
    const verdictNode = el("rl-verdict");
    const signalsNode = el("rl-signals");
    const caveatNode = el("rl-caveat");
    const probesNode = el("rl-probes");
    if (!report) {
      if (verdictNode) verdictNode.textContent = "还没有探测结果。";
      if (signalsNode) signalsNode.replaceChildren();
      if (probesNode) probesNode.replaceChildren();
      if (caveatNode) caveatNode.textContent = "";
      return;
    }
    const verdict = report.verdict || {};
    if (verdictNode) {
      verdictNode.textContent = `${verdict.label || "证据不足，无法判断"}（伪造分 ${verdict.forgedScore ?? 0} / 原生分 ${verdict.nativeScore ?? 0}）`;
      verdictNode.dataset.code = verdict.code || "";
    }
    if (signalsNode) {
      const rows = (verdict.signals || []).map((signal) => {
        const li = doc.createElement("li");
        li.textContent = `[${signal.id}·${signal.kind}] ${signal.detail}`;
        return li;
      });
      signalsNode.replaceChildren(...rows);
    }
    if (caveatNode) caveatNode.textContent = verdict.caveat || "";
    if (probesNode) {
      const rows = ["B1", "C1", "C2"].map((id) => {
        const probe = report[id] || {};
        const tr = doc.createElement("tr");
        const name = doc.createElement("td");
        name.textContent = PROBE_LABELS[id] || id;
        const status = doc.createElement("td");
        status.textContent = probe.status || "skipped";
        const why = doc.createElement("td");
        why.textContent = probe.message || probe.reason || "";
        tr.replaceChildren(name, status, why);
        return tr;
      });
      probesNode.replaceChildren(...rows);
    }
  }

  async function load() {
    try {
      const view = await api.view();
      fill(view?.config);
      state.loaded = true;
      state.status = view?.state?.status || "idle";
      state.report = view?.state?.report || null;
      paintReport(state.report);
      if (state.status === "running") {
        setBusy(true);
        void poll(state.generation);
      } else {
        setBusy(false);
      }
      notice("");
    } catch (error) {
      state.loaded = false;
      setBusy(false);
      notice(`读不到配置：${error?.message || error}`);
    }
    return state;
  }

  async function save() {
    if (!state.loaded) return state;
    try {
      const view = await api.save(readForm());
      fill(view?.config);
      const key = el("rl-apiKey");
      if (key) key.value = "";
      notice("已保存。");
    } catch (error) {
      notice(`保存失败：${error?.message || error}`);
    }
    return state;
  }

  async function start() {
    if (!state.loaded || state.running) return state;
    state.generation += 1;
    const generation = state.generation;
    setBusy(true);
    state.status = "running";
    state.error = "";
    notice("探测中：签名重放、计数对账、跨代对比依次进行，可能需要几十秒。");
    try {
      await api.start();
    } catch (error) {
      if (generation === state.generation) {
        setBusy(false);
        state.status = "error";
        state.error = String(error?.message || error);
        notice(`没能开始：${state.error}`);
      }
      return state;
    }
    if (generation === state.generation) void poll(generation);
    return state;
  }

  async function poll(generation) {
    if (generation !== state.generation) return;
    try {
      const snapshot = await api.status();
      if (generation !== state.generation) return;
      const status = snapshot?.status || "idle";
      state.status = status;
      if (status === "running") {
        state.timer = clock.set(() => void poll(generation), pollMs);
        return;
      }
      state.report = snapshot?.report || state.report;
      paintReport(state.report);
      setBusy(false);
      if (status === "done") notice("探测完成。");
      else if (status === "error") notice(`探测失败：${snapshot?.error || "未知原因"}`);
      else if (status === "stopped") notice("已停止。");
      else notice("");
    } catch (error) {
      if (generation !== state.generation) return;
      setBusy(false);
      state.status = "error";
      state.error = String(error?.message || error);
      notice(`读不到状态：${state.error}`);
    }
  }

  async function stop() {
    state.generation += 1;
    if (state.timer !== null) {
      clock.clear(state.timer);
      state.timer = null;
    }
    setBusy(false);
    state.status = "stopped";
    notice("已停止。");
    try {
      await api.stop();
    } catch (error) {
      notice(`停止请求失败：${error?.message || error}`);
    }
    return state;
  }

  function mount() {
    setBusy(false);
    const on = (id, fn) => {
      const node = el(id);
      if (node) node.addEventListener("click", () => void fn());
    };
    on("rl-save", save);
    on("rl-start", start);
    on("rl-stop", stop);
    return load();
  }

  return { mount, load, save, start, stop, poll, state, fill, paintReport };
}
