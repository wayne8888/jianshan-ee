#!/usr/bin/env bash
# install-hooks.sh — Enable .agents/hooks as the repository git hooks path
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
chmod +x \
  "${REPO_ROOT}/.agents/hooks/pre-push" \
  "${REPO_ROOT}/.agents/hooks/pre-push-secret-scan.sh" \
  "${REPO_ROOT}/.agents/hooks/install-hooks.sh"

git -C "$REPO_ROOT" config core.hooksPath .agents/hooks
echo "✅ 已啟用 Git Hooks（core.hooksPath = .agents/hooks），git push 前將自動執行機敏掃描。"
