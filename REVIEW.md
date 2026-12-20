# Review instructions

这里「失败」= 用户隐私数据（prompt / 回复 / API key）经接口、日志或 UI 泄露，用量或费用算错，或会话/工作区数据被误删、移错位置。这类发现一律 P0/P1。

- 行为主张必须附 `path:line` 与执行证据（命令、退出码或测试输出）。
- 同类问题按模式一次报全，不只报一个实例。
- 改动 `src/scanner.js`、`pricing.js`、`aggregate.js`、`sessions.js`、`config-store.js` 时，核对 `desktop/src-tauri/src/lib.rs` 的同等逻辑与 JSON 形状。
- 跳过 `dist/`、`package-lock.json` 与生成物。
- 风格、命名、措辞是 nit，最多报 5 条。
