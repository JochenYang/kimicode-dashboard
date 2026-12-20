#!/usr/bin/env bash
# Single check entry point: the Stop hook and CI run this same script.
# Expects dependencies to be installed already (npm ci, Rust toolchain).
set -euo pipefail

npm test
npm run build
(cd desktop/src-tauri && cargo test)
