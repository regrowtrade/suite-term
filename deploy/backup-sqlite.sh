#!/usr/bin/env bash
# Respaldo online consistente de SQLite para suite-term (sin detener el motor).
# Uso recomendado en cron diario:
#   15 3 * * * /opt/suite-term/deploy/backup-sqlite.sh >> /var/log/suite-term-backup.log 2>&1
set -euo pipefail

DATA_DIR="${DATA_DIR:-/var/lib/suite-term}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/suite-term}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "[ERROR] sqlite3 no está instalado. Ejecuta: sudo apt install -y sqlite3" >&2
  exit 1
fi

found=0
for db in "$DATA_DIR/hedge_state.db" "$DATA_DIR/hedge_state_testnet.db"; do
  if [ -f "$db" ]; then
    found=1
    base="$(basename "$db" .db)"
    tmp_out="$BACKUP_DIR/${base}-${STAMP}.db"
    echo "[INFO] Respaldando $db -> ${tmp_out}.gz"
    sqlite3 "$db" ".backup '${tmp_out}'"
    sqlite3 "$tmp_out" "PRAGMA integrity_check;" | grep -qx "ok"
    gzip -9 "$tmp_out"
    chmod 600 "${tmp_out}.gz"
  fi
done

if [ "$found" -eq 0 ]; then
  echo "[WARN] No se encontraron bases SQLite en $DATA_DIR"
fi

# Rotación de copias antiguas
find "$BACKUP_DIR" -type f -name '*.db.gz' -mtime +"$RETENTION_DAYS" -delete
echo "[OK] Respaldo completado ($STAMP)"
