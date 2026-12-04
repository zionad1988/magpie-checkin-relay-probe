(async () => {
  const DEFAULT_PORT = 3489;
  let port = DEFAULT_PORT;
  let theme = "";
  let lang = "";
  let tokens = null;
  let service = "";
  let collapsed = true;

  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  }

  try {
    const t = await withTimeout(window.magpie?.ready, 1500);
    if (t && typeof t === "object") {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (typeof t.lang === "string") lang = t.lang;
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
    }
  } catch { /* fallback to defaults */ }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//i.test(s)) service = s;
  } catch { /* desktop window has no proxy service url */ }

  try {
    const o = await withTimeout(window.magpie?.options?.get?.(), 1000);
    if (o && typeof o === "object") {
      const p = Number(o.port);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      if (typeof o.collapsed === "boolean") collapsed = o.collapsed;
    }
  } catch { /* ignore options read failures */ }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  if (lang) q.set("lang", lang);
  if (!collapsed) q.set("collapsed", "0");

  if (tokens) {
    const slim = {};
    for (const [k, v] of Object.entries(tokens)) {
      const s = String(v ?? "").trim();
      if (s) slim[k] = s;
    }
    if (Object.keys(slim).length) {
      try {
        q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
      } catch { /* ignore encoding error */ }
    }
  }

  function isLoopback(host) {
    const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    return h === "" || h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
  }

  function armTimeout(targetPort) {
    setTimeout(() => {
      const said = document.getElementById("said");
      if (!said) return;
      said.textContent = `本地插件服务尚未就绪（127.0.0.1:${targetPort}），请确认插件已启用或稍后重试。`;
      if (document.getElementById("boot-retry")) return;
      const btn = document.createElement("button");
      btn.id = "boot-retry";
      btn.type = "button";
      btn.textContent = "重试";
      btn.addEventListener("click", () => location.reload());
      said.parentNode.appendChild(document.createElement("br"));
      said.parentNode.appendChild(btn);
    }, 5000);
  }

  function showRemote(targetPort, target) {
    const said = document.getElementById("said");
    if (!said) return;
    const host = location.hostname.replace(/^\[|\]$/g, "");
    said.textContent = "";
    const addLine = (text, cls) => {
      const p = document.createElement("p");
      if (cls) p.className = cls;
      p.textContent = text;
      said.appendChild(p);
      return p;
    };
    addLine(`插件服务只在运行 Magpie 的机器上监听 127.0.0.1:${targetPort}。`);
    addLine("如果通过远程浏览器打开，请先建立端口转发再点击继续：");
    addLine(`ssh -N -L ${targetPort}:127.0.0.1:${targetPort} <用户名>@${host}`, "mono");
    const go = document.createElement("button");
    go.type = "button";
    go.textContent = "继续";
    go.addEventListener("click", () => location.replace(target));
    said.appendChild(go);
  }

  const hash = location.hash || "";
  if (service) {
    armTimeout(port);
    location.replace(`${service}${service.includes("?") ? "&" : "?"}${q.toString()}${hash}`);
    return;
  }

  const target = `http://127.0.0.1:${port}/?${q.toString()}${hash}`;
  if (!isLoopback(location.hostname)) {
    showRemote(port, target);
    return;
  }
  armTimeout(port);
  location.replace(target);
})();
