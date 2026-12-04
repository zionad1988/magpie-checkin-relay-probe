<div align="center">

# magpie-checkin-relay-probe (Upstream Magpie Compatible)

<p>
  <a href="README.md">简体中文</a> · <a href="README.en.md"><b>English</b></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Version-v1.2.2--vanilla.1-1f6feb?style=flat-square" alt="Version v1.2.2-vanilla.1" />
  <img src="https://img.shields.io/badge/Upstream-yetone%2Fmagpie-339933?style=flat-square" alt="Upstream yetone/magpie" />
  <img src="https://img.shields.io/badge/License-MIT-6e7681?style=flat-square" alt="License MIT" />
</p>

<p><b>Check-in &amp; Relay Probe — Upstream Magpie Compatible Edition</b><br/>
Adapted from <a href="https://github.com/Fish-under-sea/magpie-checkin-relay-probe">Fish-under-sea/magpie-checkin-relay-probe</a> to run on upstream <a href="https://github.com/yetone/magpie">yetone/magpie</a> without nested iframes or custom FISH Dock host calls.</p>

</div>

---

## ✨ What Changed for Upstream Magpie

The upstream plugin relies on FISH Dock's Magpie patches (relaxing `frame-ancestors 'self'` / `frame-src`, serving `_magpie/bridge.js` in subpaths, and exposing `magpie.call` / `checkin:state` / `relay:*`). On vanilla `yetone/magpie`:

- Nested `<iframe>` sub-pages are blocked by `sandbox allow-scripts` + `frame-ancestors 'self'` + `frame-src 'none'` (`ERR_BLOCKED_BY_RESPONSE`).
- `magpie.call` and internal `checkin:*` / `relay:*` handlers do not exist.

This fork adapts the plugin using upstream Magpie's built-in `magpie.page.service` mechanism:

1. **Single-document dual tabs (`ui/`)**: Check-in and Relay Probe render inside one HTML page with scoped IDs/CSS and zero nested `<iframe>` elements.
2. **CSP-compliant bootloader (`page/`)**: Classic script (`page/boot.js`) reads theme/language/tokens from `_magpie/bridge.js` and navigates to the plugin's own loopback service (`http://127.0.0.1:3489/` or `magpie.service` under `magpie web`).
3. **Self-hosted local backend (`index.mjs`, `lib/`)**:
   - **Check-in (`lib/checkin.mjs`)**: Aggregates state from Magpie's config directory (`settings.json`, `plugins.json`, `plugin-providers.json`, `plugin-auth.json`, `plugin-checkin.json`, `credits-daily.json`), persists toggles atomically to `settings.json`, and executes `magpie accounts checkin --json`.
   - **Relay Probe (`lib/relay.mjs`)**: Implements the B1 thinking-signature replay/tamper probe, C1 `count_tokens` vs `usage.input_tokens` check, C2 cross-generation tokenizer comparison, and verdict scoring, saving config to `relay-probe.json`.
4. **Port handover on host recycle (`index.mjs`)**: Retries `EADDRINUSE` during retiring-host overlap and closes keep-alive sockets immediately on `stdin` close.

---

## 📦 Installation

Add directly in upstream Magpie's Plugins view:

```text
github:zionad1988/magpie-checkin-relay-probe
```

Or point `plugins.json` to a local clone directory. Port defaults to `3489` and can be customized via plugin option `port`.

---

## 🧪 Testing

```bash
node --test "test/*.test.mjs"
```

---

## 📄 License

[MIT](LICENSE) — UI & probe design derived from [Fish-under-sea/magpie-checkin-relay-probe](https://github.com/Fish-under-sea/magpie-checkin-relay-probe).
