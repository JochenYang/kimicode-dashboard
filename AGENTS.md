# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project overview

`kimicode-dashboard` (MIT) is a local, privacy-safe usage dashboard for the Kimi Code CLI. It reads the Kimi Code data home (default `~/.kimi-code`; overridable via `KIMI_CODE_HOME`, CLI `--home`, or the in-app path picker) and shows token usage, estimated cost, model stats, a daily trend chart, a GitHub-style heatmap, a session manager, and a `config.toml` model/provider editor.

Privacy is the product constraint: the usage pipeline extracts only model name, timestamp, and token counts from `sessions/**/wire.jsonl` `usage.record` lines. Prompts, replies, tool dumps, API keys, and provider credentials must never be shown, logged, or returned by any endpoint.

The same React UI ships in two forms:
- Web: zero-dependency Node.js HTTP server (`src/server.js`) serving the built UI and `/api/*`.
- Desktop: Tauri 2 shell whose `desktop/src-tauri/src/lib.rs` reimplements the whole data pipeline in Rust with the same JSON shapes as the Node API.

## Build and development commands

```bash
npm test                    # node --test test/*.test.js
npm run build               # production frontend -> dist/
npm start                   # serve API + built UI on 127.0.0.1:3847
npm run dev                 # API 127.0.0.1:3847 + Vite HMR 127.0.0.1:5173
node src/server.js --no-open --port 3847 --home <dir>
cd desktop/src-tauri && cargo test   # Rust pipeline parity tests
npm run tauri:dev           # desktop dev window
npm run tauri:build         # unsigned release bundles
```

Node >= 18, CommonJS (`"type": "commonjs"`). No lint/typecheck/formatter is configured. `dist/` is the Vite output consumed by Tauri (`frontendDist` points at `../../dist`).

## Non-obvious contracts

- `usageScope` must stay `"turn"`: session-level records are aggregates and would double-count.
- All aggregation uses local calendar time. Ranges: `today | 7d | 30d | all`. Server default is `range=30d`; the UI persists `kcd_range` (default `"all"`).
- The scan cache lives 15s in memory per home. Mutations (config edits, session archive/delete/workspace moves) must invalidate it (`cache.scannedAt = 0`) or callers see stale data.
- `web/src/lib/backend.js` is the single data layer: every exported function has a web (`fetch /api/...`, home as query param) and a Tauri (`invoke("<command>")`, `homeOverride`) branch with identical payload keys. A new endpoint/command must be added to both branches, the Rust struct/command, and the consuming page in one change.
- Node and Rust must produce the same JSON shape and fallbacks. The bundled catalog is embedded in Rust with `include_str!("../../../src/data/builtin-catalog.json")`; keep that file valid JSON.
- Error convention: `{ error: "<code>", message }`; `not_found` → 404, `invalid_*` → 400, `exists` → 409, `no_models` → 422, `upstream_failed` → 502, `invalid_toml | read_failed | write_failed | catalog_missing` → 500. Keep `mapSessionError` / `mapConfigError` in sync when adding error codes.
- The `__` alias prefix is reserved by the runtime (`__kimi_env_model__`, derived secondary model) and is never writable through the config API.
- Catalog fallback chain: live `https://models.dev/api.json` → `~/.kimicode-dashboard/catalog-cache.json` → `src/data/builtin-catalog.json`. Cache failures must never break the catalog path (silent fallback).
- No router library: page state lives in `App.jsx` (`kcd_page`); `/sessions` and `/models` are cosmetic paths handled by the server's SPA fallback.
- All user-facing strings go through `t(key)` with zh/en packs in `web/src/i18n.js`; never hardcode visible copy.
- Versioning: bump `package.json`, `desktop/src-tauri/Cargo.toml`, and `desktop/src-tauri/tauri.conf.json` together; README badges and `catalog.js` user-agent also mention the version.
- `web/index.html` loads IBM Plex fonts from Google Fonts; offline desktop builds fall back to system stacks in `tailwind.config.js`.

## Tests

- Node tests use `node:test` + `node:assert/strict` with `fs.mkdtempSync(os.tmpdir()...)` fixtures and `before`/`after` cleanup. Privacy assertions are first-class: assert secret strings never appear in outputs.
- Rust tests live in `desktop/src-tauri/src/lib.rs` `#[cfg(test)] mod tests` and assert parity with Node behavior. Add matching Node and Rust tests when changing the shared pipeline.
- Environment-sensitive tests save/restore `process.env`.

## Privacy and security rules (hard requirements)

- Never return, log, or persist prompt/reply text, tool arguments, API keys, or provider credentials from the usage pipeline. `scanner.js` keeps only model/time/tokens by design — do not add content fields.
- `model-map.js` strips lines matching `api_key|token|secret|password|authorization` (and `*KEY|TOKEN|SECRET|PASSWORD =`) before parsing `config.toml`.
- `config-store.js` masks `api_key` → `has_api_key` and drops `env` values (keys only). Controlled exception: `revealProviderApiKey` returns one provider's key on explicit request from the local UI (eye toggle); it must never leak into list responses. Writes are atomic (tmp file + rename) with best-effort `config.toml.kcd-bak` backup; unknown sections preserved.
- Session preview (`getSessionPreview`) shows truncated role/text only (≤ 80 messages, ≤ 2500 chars each), dedupes repeated turns, redacts `looksLikeSecret` matches, and never includes tool events or usage.
- Path safety: workspace ids must match `wd_[A-Za-z0-9._-]+`, session ids `^session_[0-9a-fA-F-]{8,}$`; every filesystem operation validates the resolved path stays under the sessions root (`assertSafeSessionPath`, `resolveActivePath`). Static file serving blocks path traversal; request bodies are capped at 1 MB.
- The server binds `127.0.0.1` by default. Deletes require `confirm: true`. Deleting a session scrubs matching `session_index.jsonl` lines (best-effort) and removes the directory; workspace delete is only allowed when empty unless `force`.
- `desktop/src-tauri/capabilities/default.json` stays limited to core + `shell:allow-open`; `tauri.conf.json` CSP is `null` — do not weaken either without review.
