#!/usr/bin/env bash
# RiskChart Pro — Safe Daily Backup Script for VPS ./data/
# IMPORTANT:
#   - ONLY push to a PRIVATE GitHub repository (NEVER a public repository!).
#   - Automatically EXCLUDES cache/ and plaintext telegram.json (Bot Token / Chat ID).
#   - If BACKUP_ENCRYPT_PASS is set, optionally archives telegram.json into AES-256 encrypted telegram.json.enc.
#
# Usage:
#   DATA_DIR=/home/ubuntu/binance-risk-chart/data \
#   BACKUP_REPO_DIR=/home/ubuntu/riskchart-data-backup \
#   ./scripts/backup_data.sh
set -euo pipefail

DATA_DIR="${DATA_DIR:-$(cd "$(dirname "$0")/.." && pwd)/data}"
BACKUP_REPO_DIR="${BACKUP_REPO_DIR:-}"

if [ -z "$BACKUP_REPO_DIR" ] || [ ! -d "$BACKUP_REPO_DIR/.git" ]; then
  echo "[Backup] ERROR: Set BACKUP_REPO_DIR to a cloned PRIVATE git backup repository." >&2
  exit 1
fi

mkdir -p "$BACKUP_REPO_DIR/data"

# Copy non-secret persistent state files only (strictly excludes cache/ and plaintext telegram.json)
for fname in profiles.json alerts.json journal.json tg_state.json; do
  if [ -f "$DATA_DIR/$fname" ]; then
    cp -f "$DATA_DIR/$fname" "$BACKUP_REPO_DIR/data/$fname"
  fi
done

# Never allow plaintext telegram.json inside backup repo
rm -f "$BACKUP_REPO_DIR/data/telegram.json"

# Optional AES-256-CBC encrypted backup of telegram.json if passphrase is supplied via env
if [ -n "${BACKUP_ENCRYPT_PASS:-}" ] && [ -f "$DATA_DIR/telegram.json" ] && command -v openssl >/dev/null 2>&1; then
  openssl enc -aes-256-cbc -pbkdf2 -salt \
    -in "$DATA_DIR/telegram.json" \
    -out "$BACKUP_REPO_DIR/data/telegram.json.enc" \
    -pass env:BACKUP_ENCRYPT_PASS
fi

cd "$BACKUP_REPO_DIR"
git add -A
if git diff --cached --quiet; then
  echo "[Backup] No changes since last backup."
  exit 0
fi

STAMP="$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M UTC+8')"
git commit -m "chore(backup): daily RiskChart data snapshot (${STAMP})" >/dev/null
git push origin HEAD >/dev/null
echo "[Backup] Pushed snapshot (${STAMP}) successfully."
