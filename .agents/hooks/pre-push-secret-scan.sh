#!/usr/bin/env bash
# pre-push-secret-scan.sh
# Scans repository files for hardcoded private tokens, API keys, private keys,
# and leaked plaintext credentials before git push.
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO_ROOT"

echo "🔍 [pre-push-secret-scan] 正在掃描儲存庫檔案是否含寫死之私人 Token / API Key / 明文帳密..."

# Build patterns via concatenation so this script never triggers itself
PAT_GH="(gh""p_|gh""o_|gh""u_|gh""s_|gh""r_|github_""pat_)[A-Za-z0-9_]{20,}"
PAT_SK="(sk""-proj-|sk""-ant-|sk""-)[A-Za-z0-9_-]{20,}"
PAT_SLACK="xox""[baprs]-[A-Za-z0-9-]{10,}"
PAT_AWS="AK""IA[0-9A-Z]{16}"
PAT_GOOGLE_OAUTH="ya""29\.[0-9A-Za-z_-]{20,}"
PAT_PRIVKEY="-----BEGIN ""(RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----"
PAT_ENV_TOKEN="(FIREBASE_""TOKEN|GH_""TOKEN|GITHUB_""TOKEN|OPENAI_""API_KEY|GEMINI_""API_KEY)[[:space:]]*[:=][[:space:]]*['\"]?[A-Za-z0-9_./-]{16,}['\"]?"
PAT_LEGACY_CREDS="(Ab99""20660|Adam""50198|@Nick""2000|MPnT""XFfz|C43a""RzS6|@Adam""555)"

# Collect files tracked by git plus untracked non-ignored files
mapfile -t FILES < <(git ls-files --cached --others --exclude-standard)

FOUND=0
SCANNED=0

scan_regex() {
  local label="$1"
  local pattern="$2"
  local file="$3"
  if grep -nE "$pattern" "$file" >/dev/null 2>&1; then
    echo "❌ [BLOCKED] 偵測到疑似 ${label} 於檔案：${file}"
    grep -nE "$pattern" "$file" | sed 's/^/    L/' | cut -c1-140
    FOUND=1
  fi
}

for f in "${FILES[@]}"; do
  [ -f "$f" ] || continue
  # Skip binary files
  if ! grep -Iq . "$f" 2>/dev/null; then
    continue
  fi
  SCANNED=$((SCANNED + 1))

  scan_regex "GitHub Token" "$PAT_GH" "$f"
  scan_regex "API Secret Key (sk-*)" "$PAT_SK" "$f"
  scan_regex "Slack Token" "$PAT_SLACK" "$f"
  scan_regex "AWS Access Key" "$PAT_AWS" "$f"
  scan_regex "Google OAuth Token" "$PAT_GOOGLE_OAUTH" "$f"
  scan_regex "Private Key Block" "$PAT_PRIVKEY" "$f"
  scan_regex "Hardcoded Env Token" "$PAT_ENV_TOKEN" "$f"
  scan_regex "Legacy Plaintext Password" "$PAT_LEGACY_CREDS" "$f"

  # Check Google API keys outside Firebase Web SDK firebaseConfig apiKey
  PAT_GAPI="AIza""Sy[0-9A-Za-z_-]{33}"
  if grep -nE "$PAT_GAPI" "$f" >/dev/null 2>&1; then
    # Allow public Firebase client web apiKey inside index.html / login.html only
    if [ "$f" = "index.html" ] || [ "$f" = "login.html" ]; then
      if grep -nE "$PAT_GAPI" "$f" | grep -vE 'apiKey:[[:space:]]*"AIza' >/dev/null 2>&1; then
        echo "❌ [BLOCKED] 偵測到非 Firebase Web SDK 設定之 Google API Key 於檔案：${f}"
        FOUND=1
      fi
    else
      echo "❌ [BLOCKED] 偵測到寫死的 Google API Key 於檔案：${f}"
      FOUND=1
    fi
  fi
done

if [ "$FOUND" -ne 0 ]; then
  echo ""
  echo "⛔ [pre-push-secret-scan] 掃描未通過！已阻擋 git push，請移除機敏資訊後再推送。"
  exit 1
fi

echo "✅ [pre-push-secret-scan] 掃描完成（共檢查 ${SCANNED} 個檔案），未發現寫死的私人 Token／API Key／明文密碼。"
exit 0
