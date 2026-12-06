#!/usr/bin/env bash
# install-plugin.sh — Sync .agents/ops-workbench/ into ~/.gemini/config/plugins/ops-workbench/
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${HOME}/.gemini/config/plugins/ops-workbench"

mkdir -p "${DEST_DIR}/ui"
cp -f "${SRC_DIR}/plugin.json" "${DEST_DIR}/plugin.json"
cp -f "${SRC_DIR}/config.json" "${DEST_DIR}/config.json"
cp -f "${SRC_DIR}/server.mjs" "${DEST_DIR}/server.mjs"
cp -f "${SRC_DIR}/README.md" "${DEST_DIR}/README.md"
cp -f "${SRC_DIR}/ui/sidebar.html" "${DEST_DIR}/ui/sidebar.html"
chmod +x "${DEST_DIR}/server.mjs"

echo "✅ 已將 ops-workbench 同步安裝至 ${DEST_DIR}"
