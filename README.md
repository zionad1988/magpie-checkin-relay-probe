<div align="center">

# magpie-checkin-relay-probe（原版 Magpie 兼容版）

<p>
  <a href="README.md"><b>简体中文</b></a> · <a href="README.en.md">English</a>
</p>

<p>
  <img src="https://img.shields.io/badge/Version-v1.2.2--vanilla.1-1f6feb?style=flat-square" alt="Version v1.2.2-vanilla.1" />
  <img src="https://img.shields.io/badge/Upstream-yetone%2Fmagpie-339933?style=flat-square" alt="Upstream yetone/magpie" />
  <img src="https://img.shields.io/badge/License-MIT-6e7681?style=flat-square" alt="License MIT" />
</p>

<p><b>签到 &amp; 探针 · 原版 Magpie 兼容版页面插件</b><br/>
基于 <a href="https://github.com/Fish-under-sea/magpie-checkin-relay-probe">Fish-under-sea/magpie-checkin-relay-probe</a> 改造，移除嵌套 <code>&lt;iframe&gt;</code> 与 FISH Dock 专属 <code>magpie.call</code> 依赖，通过原版 Magpie 的 <code>magpie.page.service</code> 与本地服务提供完整功能。</p>

</div>

---

## ✨ 为什么需要此兼容版

上游 [Fish-under-sea/magpie-checkin-relay-probe](https://github.com/Fish-under-sea/magpie-checkin-relay-probe) 依赖 FISH Dock 定制版 Magpie（如移除 `frame-ancestors 'self'`、放行 `frame-src`、开放 `magpie.call` 与 `checkin:state` 等）。在原版 [yetone/magpie](https://github.com/yetone/magpie) 中安装原仓库版本时：

- 子帧会被原版 CSP（`sandbox allow-scripts` + `frame-ancestors 'self'` + `frame-src 'none'`）拦截并提示 **「已阻止此内容。请与网站所有者联系以解决此问题。」**；
- 原版 Magpie 宿主不提供 `magpie.call` 与 `checkin:state`、`relay:*` 等内部通道。

本仓库将其改造为直接兼容原版 Magpie：

1. **无嵌套 `<iframe>` 单文档界面**：将「签到」与「中转站探针」合并到同一个 HTML 页面（`ui/`）内标签切换。
2. **标准引导页 + `magpie.page.service`**：`page/index.html` + `page/boot.js` 仅使用经典脚本读取主题/语言 Token 与服务端口，然后跳转到插件自带的本地 HTTP 服务（默认 `127.0.0.1:3489`），支持 `magpie web` 远程反代与主题实时跟随。
3. **内置本地后端**：
   - **签到（`lib/checkin.mjs`）**：读取 Magpie 本地配置目录（`settings.json`、`plugins.json`、`plugin-providers.json`、`plugin-auth.json`、`plugin-checkin.json`、`credits-daily.json`），支持厂商/账号开关同步写入 `settings.json`，并通过本机 `magpie accounts checkin --json` 执行「立即签到」。
   - **中转站探针（`lib/relay.mjs`）**：在插件本地服务内执行 B1（thinking 签名重放与篡改校验）、C1（`count_tokens` 与 `usage.input_tokens` 对账）、C2（跨代 tokenizer 计数对比）三组探测并给出综合判定，配置保存至 Magpie 配置目录的 `relay-probe.json`。
4. **宿主热重启端口交接（`index.mjs`）**：在 Magpie 宿主异步退场与新宿主启动重叠期间自动等待重试接管 `127.0.0.1:3489`，并在宿主退出时立即释放连接，避免出现 `127.0.0.1 拒绝连接`。

---

## 🧩 目录结构

```text
├── index.mjs           插件宿主入口（启动本地服务与端口平滑交接）
├── package.json        声明 main 与 magpie.page.service
├── lib/
│   ├── server.mjs      127.0.0.1 HTTP 服务（CORS + 静态页面 + API）
│   ├── checkin.mjs     签到状态聚合、开关写入与 CLI 触发
│   └── relay.mjs       B1 / C1 / C2 探针与判定逻辑
├── page/
│   ├── index.html      沙箱引导页（无嵌套 iframe）
│   ├── boot.js         读取主题/端口后跳转到本地服务
│   └── icon.png / svg  侧边栏与插件列表图标
├── ui/
│   ├── index.html      签到 & 探针统一单页
│   ├── app.js          标签切换、签到交互与主题监听
│   ├── checkin-view.js 签到视图纯逻辑
│   ├── relay-ui.js     探针页面状态机
│   ├── style.css       双页统一样式（跟随 --magpie-* 变量）
│   └── logos/          各厂商图标
└── test/               Node 内置测试套件
```

---

## 📦 安装方式

在原版 Magpie 的「插件」页直接添加：

```text
github:zionad1988/magpie-checkin-relay-probe
```

或将仓库克隆到本地后，在 `plugins.json` 中以本地路径添加（可通过 `options.port` 自定义端口，默认 `3489`）。

---

## 🧪 测试

```bash
node --test "test/*.test.mjs"
```

---

## 📄 许可证

[MIT](LICENSE) — 页面交互逻辑与视觉样式源自 [Fish-under-sea/magpie-checkin-relay-probe](https://github.com/Fish-under-sea/magpie-checkin-relay-probe)。
