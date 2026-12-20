# AGENTS.md

Guidance for AI coding agents working in this repository. Read this first; it
summarizes how the project is built, where things live, and the rules that
must not be broken.

## Project overview

`kimicode-dashboard` (v1.6.2, MIT) is a **local, privacy-safe usage dashboard
for the Kimi Code CLI**. It reads the Kimi Code data home (default
`~/.kimi-code`, Windows `%USERPROFILE%\.kimi-code`, overridable via
`KIMI_CODE_HOME` / CLI `--home` / in-app path picker) and shows token usage,
estimated cost, model stats, a daily trend chart, a GitHub-style heatmap, a
session manager, and a `config.toml` model/provider editor.

Privacy is the core product constraint: the usage pipeline extracts **only
model name, timestamp, and token counts** from `sessions/**/wire.jsonl`
`usage.record` lines. Prompts, replies, tool dumps, API keys, and provider
credentials must never be shown, logged, or returned by any endpoint.

The app ships in two forms sharing one React UI:

- **Web**: a zero-dependency Node.js HTTP server (`src/server.js`) that serves
  the built UI and the `/api/*` JSON endpoints.
- **Desktop**: a Tauri 2 (Rust) shell that reimplements the whole data
  pipeline in Rust with the **same JSON shapes** as the Node API.

## Repository layout

```
src/                 Node backend (CommonJS, zero runtime deps besides smol-toml)
  server.js          HTTP server: /api/* routes, static file serving, SPA fallback
  paths.js           kimi home resolution (~, %VAR%, KIMI_CODE_HOME, candidates)
  scanner.js         walk sessions/**/wire.jsonl → usage records (turn-level only)
  model-map.js       config.toml model aliases + KIMI_MODEL_* env channel, secret-stripping
  pricing.js         official Kimi API list prices (USD/1M) + fallback pricing
  aggregate.js       range filtering, totals, daily/dailyByModel, recent, heatmap
  sessions.js        session list/archive/unarchive/delete/preview, workspace delete
  config-store.js    safe config.toml read/write (masked view, atomic save + .kcd-bak)
  catalog.js         models.dev provider catalog (remote → disk cache → builtin)
  i18n.js            server-side locale detection + fallback messages
  data/builtin-catalog.json   bundled catalog snapshot (also included by Rust)
web/                 React frontend (Vite root)
  index.html
  public-assets/     static assets (kimi-logo.png)
  src/main.jsx       entry, React 19 StrictMode, Tauri right-click suppression
  src/App.jsx        SPA shell: usage page + tabs; locale/range/home state
  src/i18n.js        full zh/en message packs (all user-facing strings live here)
  src/format.js      fmtInt / fmtTokens / fmtUsd / fmtPct / fmtTime helpers
  src/lib/backend.js transparent fetch-vs-Tauri-invoke data layer (keep both in sync!)
  src/lib/utils.js   cn() (clsx + tailwind-merge)
  src/pages/ModelsPage.jsx   provider/model config UI (catalog import + manual)
  src/pages/SessionsPage.jsx session manager UI
  src/components/    DailyBars.jsx, Heatmap.jsx, KimiLogo.jsx, ui/* (shadcn-style)
  src/styles.css     Tailwind base; dark theme tokens, heatmap palette
desktop/src-tauri/   Tauri 2 shell
  src/lib.rs         entire Rust data pipeline + 21 tauri commands + unit tests
  src/main.rs        entry (windows_subsystem)
  Cargo.toml         tauri 2, serde, chrono, regex, dirs, walkdir, fs_extra, toml, ureq
  tauri.conf.json    frontendDist ../../dist, devUrl 127.0.0.1:5173
  capabilities/default.json  core + shell:allow-open only
test/                Node tests (node --test)
.github/workflows/desktop.yml  multi-OS desktop build; tag v* → GitHub Release
dist/                Vite build output (gitignored)
```

## Build and development commands

```bash
npm install          # deps
npm run dev          # API (127.0.0.1:3847) + Vite HMR (127.0.0.1:5173, /api proxied) via concurrently
npm run dev:api      # API server only
npm run dev:web      # Vite only
npm run build        # production frontend → dist/
npm start            # serve API + built UI on 127.0.0.1:3847
npm test             # node --test test/*.test.js
npm run tauri:dev    # desktop dev window (needs Rust stable + Tauri CLI 2)
npm run tauri:build  # unsigned release bundles under desktop/src-tauri/target/
# Rust tests (desktop pipeline parity):
cd desktop/src-tauri && cargo test
```

Server CLI: `node src/server.js [--home|--dir <path>] [--port|-p <n>]
[--host <host>] [--no-open] [-h|--help]`. Defaults: port 3847, host
127.0.0.1, auto-detected home.

Node version requirement: **>= 18**. The package is `"type": "commonjs"`.

## Architecture and key contracts

### Data pipeline (Node and Rust implement identical logic)

1. `paths.js` resolves the kimi home (override → `KIMI_CODE_HOME` → `~/.kimi-code`).
2. `scanner.js` walks `<home>/sessions/**/wire.jsonl` (skips `blobs/`,
   `tasks/`, `node_modules`), parses only lines containing `"usage.record"`,
   and keeps only `usageScope === "turn"` rows (session-level rows would
   double-count). Per record it stores `time`, raw/resolved/display model,
   `inputOther`, `output`, `inputCacheRead`, `inputCacheCreation`, computed
   cost, and a `sessionHint` (workspace/session/agent basenames — no content).
3. `pricing.js` maps the model to one of 6 Kimi SKUs by regex patterns;
   unknown models fall back to K2.6 rates with `costEstimated: true`.
4. `aggregate.js` computes per-range stats: `totals`, `daily`, `dailyByModel`
   (top 6 series + `__others__`, continuous calendar days within 93 days),
   `models` (sorted by totalTokens), `recent` (capped at 500), and the
   heatmap (53 weeks, 5 intensity levels, local calendar days).

All aggregation is in **local calendar time** (`dayKey` uses local date).
Ranges: `today | 7d | 30d | all`.

### API surface (`src/server.js`)

- `GET /api/health`, `/api/locale`, `/api/paths`, `/api/prices`
- `GET /api/summary?home=&range=&refresh=` — 15s in-memory scan cache keyed by
  home; `refresh=1` forces a rescan. Returns `stats`, `heatmap`, `allModels`,
  `rangeTotals`, `meta`, `modelMap`.
- Session endpoints: `GET /api/sessions?status=active|archived|all&workspace=`,
  `POST /api/sessions/{archive,unarchive,delete}`, `GET /api/sessions/preview`,
  `POST /api/workspaces/delete` (empty workspaces only). Mutations require
  `confirm: true` for deletes; archive/unarchive/delete invalidate the scan
  cache (`cache.scannedAt = 0`).
- Config endpoints: `GET /api/config`, `POST /api/config/providers`,
  `DELETE /api/config/providers/<id>`, `POST /api/config/providers/<id>/models`,
  `DELETE /api/config/models/<alias>`, `POST /api/config/default-model`,
  `POST /api/config/secondary-model`.
- Provider key/model helpers: `GET /api/config/providers/<id>/api-key`
  (explicit single reveal for the eye toggle; masked everywhere else),
  `GET /api/config/providers/<id>/remote-models` (live model list from the
  provider's own API, catalog-enriched), `POST /api/config/providers/<id>/models/bulk`
  (atomic batch save used by the fetch-models dialog).
  Remote-model enrichment resolves catalog metadata in three passes — exact id,
  variant-stripped (`:free`/`-latest`), then version-stripped (`deepseek-flash`
  → `deepseek-v4-flash`) — and falls back to the provider's own response
  (`context_length`, `architecture`, `supported_parameters`…) plus a
  name-based reasoning inference. Approximate hits carry `approx: true`,
  inferred entries `inferred: true`, so the UI can label them.
- Provider ids follow kimi-code's permissive rule: any characters except
  `/`, `\` and control characters (spaces, dots and CJK are legal).
- Catalog: `GET /api/catalog?refresh=`, `POST /api/catalog/import`.

Error convention: `{ error: "<code>", message }` where `not_found` → 404,
`invalid_*` → 400, `exists` → 409, `no_models` → 422, `upstream_failed` → 502, and
`invalid_toml | read_failed | write_failed | catalog_missing` → 500. Keep the
mapping in `mapSessionError`/`mapConfigError` up to date when adding errors.

### Frontend

- No router library: page state lives in `App.jsx` (`kcd_page`), URLs
  `/sessions` and `/models` are cosmetic via `history.replaceState`; the
  server SPA-fallbacks those paths to `index.html`.
- Persisted UI state in localStorage: `kcd_locale`, `kcd_home`, `kcd_range`,
  `kcd_page`.
- `web/src/lib/backend.js` is the single data layer: every exported function
  has a web (`fetch` to `/api/...`) branch and a Tauri (`invoke("<command>")`)
  branch. **Any new endpoint/command must be added to both branches** with the
  same payload keys (web uses `home` query param, Tauri uses `homeOverride`
  argument).
- All user-facing strings go through `t(key)` with zh/en packs in
  `web/src/i18n.js`. Never hardcode visible copy. String interpolation uses
  `{placeholder}` templates + `fill()`.
- Design: dark Linear-like theme, teal accent, CSS variables in `styles.css`,
  shadcn-style Radix primitives in `components/ui/`. Respect
  `prefers-reduced-motion` (Framer Motion + CSS already do).

### Tauri desktop

- `desktop/src-tauri/src/lib.rs` reimplements paths/scanner/pricing/
  aggregate/heatmap/sessions/config/catalog in Rust. Structs use
  `#[serde(rename_all = "camelCase")]` and must stay byte-compatible with the
  Node JSON responses. The bundled catalog is embedded via
  `include_str!("../../../src/data/builtin-catalog.json")` — keep that file
  valid JSON when editing.
- Registered commands: `get_paths, get_prices, get_summary, list_sessions,
  archive_session, unarchive_session, delete_session, delete_workspace,
  get_session_preview, get_config, save_provider, delete_provider,
  reveal_provider_api_key, save_model, save_models_bulk, delete_model,
  set_default_model, set_secondary_model, get_catalog, import_catalog,
  fetch_provider_models`. `reveal_provider_api_key` mirrors the Node reveal
  endpoint: single provider, explicit request, never in list responses.
- Config writes use `toml` crate tables; reads fall back to regex-based
  secret stripping (mirroring `src/model-map.js`).
- `tauri.conf.json`: `frontendDist` points at `../../dist`; `beforeBuildCommand`
  runs `npm run build`. CSP is `null` — do not weaken further without review.

## Testing

- Node: `node --test test/*.test.js` using `node:test` + `node:assert/strict`
  (62 tests, all passing). Tests use `fs.mkdtempSync(os.tmpdir()...)`
  fixtures with `before`/`after` cleanup. Name tests by behavior
  (Arrange–Act–Assert). Privacy assertions are first-class: tests assert that
  secret strings never appear in outputs (e.g. `blob.includes("SECRET") ===
  false`).
- Rust: `cargo test` in `desktop/src-tauri` — unit tests in `lib.rs`'s
  `#[cfg(test)] mod tests`, using `std::env::temp_dir()` fixtures. They assert
  parity with the Node behavior (same shapes, same fallbacks).
- When adding a feature to the Node pipeline, add matching Node tests; when
  it also affects desktop, add matching Rust tests.
- Environment-sensitive tests must save/restore `process.env` (see
  `test/paths.test.js` and `test/model-map.test.js` patterns).

## Code style

- Node: CommonJS, `"use strict"`, `module.exports`, JSDoc for non-obvious
  behavior. No formatting/lint tooling is configured — keep the existing
  style (2-space indent, single quotes, trailing commas).
- Frontend: JSX components, `@/` alias for `web/src`, `cn()` for class
  merging, `useMemo`/`useCallback` for derived values, comments only for
  design intent (the codebase favors them over terse code in tricky spots).
- Rust: follow the existing `lib.rs` structure (types → helpers → commands →
  tests); `snake_case` functions, `camelCase` wire fields via serde.
- Git commits: `<type>(<scope>): <subject>` — e.g. `fix(sessions): ...`,
  `feat(models): ...`, `chore(release): bump version to x.y.z`; subject in
  English imperative, lowercase. Do not commit/push without explicit
  instruction.
- Versioning: bump `package.json`, `desktop/src-tauri/Cargo.toml`, and
  `desktop/src-tauri/tauri.conf.json` together; README badges/description and
  `catalog.js` user-agent mention the version too.

## Privacy and security rules (hard requirements)

- Never return, log, or persist prompt/reply text, tool arguments, API keys,
  or provider credentials from the usage pipeline. `scanner.js` keeps only
  model/time/tokens by design — do not add content fields.
- `model-map.js` strips lines matching `api_key|token|secret|password|
  authorization` (and `*KEY|TOKEN|SECRET|PASSWORD =`) **before** parsing
  `config.toml`.
- `config-store.js` view masks `api_key` → `has_api_key` and drops `env`
  values (keys only). One controlled exception: `revealProviderApiKey` returns
  a single provider's key on explicit request from the local UI (eye toggle);
  it must never leak into list responses. Writes are atomic (tmp file + rename)
  with a best-effort `config.toml.kcd-bak` backup; unknown config sections are
  preserved.
- Session preview (`getSessionPreview`) shows truncated role/text only
  (≤ 80 messages, ≤ 2500 chars each), dedupes repeated turns, redacts
  `looksLikeSecret` matches, and never includes tool events or usage.
- Path safety: workspace ids must match `wd_[A-Za-z0-9._-]+`, session ids
  `^session_[0-9a-fA-F-]{8,}$`; every filesystem operation validates the
  resolved path stays under the sessions root (see `assertSafeSessionPath`,
  `resolveActivePath`). The server also blocks path traversal on static files
  and caps request bodies at 1 MB.
- The server binds `127.0.0.1` by default; deletions require `confirm: true`.
- Deleting a session scrubs matching lines from `session_index.jsonl`
  (best-effort) and removes the directory recursively. Deleting a workspace
  is only allowed when it contains no sessions (unless `force`).

## Gotchas

- `usageScope` must stay `"turn"`; session-scope records are aggregates and
  would double-count.
- The 15s scan cache means mutations (config edits, session moves) must
  invalidate it (`cache.scannedAt = 0`) or callers see stale data.
- `fetchCatalogOrBuiltIn` chain: live `https://models.dev/api.json` →
  `~/.kimicode-dashboard/catalog-cache.json` → bundled snapshot. Cache
  failures must never break the catalog path (silent fallback).
- Frontend `fetchSummary` defaults to `range=30d` on the server but the UI
  persists `kcd_range` (default `"all"`) — keep them consistent when touching
  range logic.
- The `__` alias prefix is reserved by the runtime (`__kimi_env_model__`,
  derived secondary model) and must never be writable through the config API.
- `web/index.html` loads IBM Plex fonts from Google Fonts — offline desktop
  builds fall back to system font stacks defined in `tailwind.config.js`.
- When changing the API JSON shape, update: Node handler, Rust struct,
  `backend.js` web+Tauri branches, and any consuming page — in one change.
