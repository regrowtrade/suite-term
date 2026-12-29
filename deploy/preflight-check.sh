#!/usr/bin/env bash
# Verificación previa al despliegue de suite-term en el VPS.
# Ejecutar desde la raíz del repositorio en el servidor (ej. /opt/suite-term).
# No imprime secretos ni realiza órdenes.
set -euo pipefail

ROOT_DIR="${1:-/opt/suite-term}"
ENGINE_ENV="$ROOT_DIR/services/engine/.env"
WEB_ENV="$ROOT_DIR/apps/web/.env.local"
FAIL=0

ok()   { echo "[OK]   $1"; }
warn() { echo "[WARN] $1"; }
err()  { echo "[FAIL] $1"; FAIL=1; }

echo "=== 1. Conectividad a Binance Futures (detectar geo-bloqueo HTTP 451) ==="
for url in \
  "https://fapi.binance.com/fapi/v1/time" \
  "https://demo-fapi.binance.com/fapi/v1/time"; do
  code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 8 "$url" || echo "000")"
  if [ "$code" = "200" ]; then
    ok "$url -> HTTP $code"
  elif [ "$code" = "451" ]; then
    err "$url -> HTTP 451 (IP bloqueada por Binance). Cambia de región/IP antes de continuar."
  else
    warn "$url -> HTTP $code (verifica DNS/firewall/estado del servicio)"
  fi
done

echo ""
echo "=== 2. Permisos y presencia de archivos .env ==="
for f in "$ENGINE_ENV" "$WEB_ENV"; do
  if [ ! -f "$f" ]; then
    err "Falta $f"
    continue
  fi
  perm="$(stat -c '%a' "$f" 2>/dev/null || echo '???')"
  if [ "$perm" = "600" ] || [ "$perm" = "400" ]; then
    ok "$f (permisos $perm)"
  else
    warn "$f tiene permisos $perm (recomendado: chmod 600 $f)"
  fi
done

echo ""
echo "=== 3. Variables críticas (sin mostrar valores) ==="
check_var() {
  local file="$1" key="$2" min_len="${3:-1}"
  [ -f "$file" ] || return
  local line val
  line="$(grep -E "^${key}=" "$file" | tail -n1 || true)"
  val="${line#*=}"
  if [ -z "$val" ]; then
    err "$key está vacío en $file"
  elif [ "${#val}" -lt "$min_len" ]; then
    err "$key en $file tiene longitud insuficiente (mínimo $min_len)"
  else
    ok "$key configurado en $file"
  fi
}

check_var "$ENGINE_ENV" "ENGINE_API_SECRET" 32
check_var "$WEB_ENV" "DATABASE_URL" 12
check_var "$WEB_ENV" "NEON_AUTH_BASE_URL" 10
check_var "$WEB_ENV" "NEON_AUTH_COOKIE_SECRET" 32
check_var "$WEB_ENV" "ENGINE_API_SECRET" 32
check_var "$WEB_ENV" "ENGINE_OPERATOR_USER_ID" 4
check_var "$WEB_ENV" "APP_ORIGIN" 10
check_var "$WEB_ENV" "ENGINE_WS_URL" 12

if [ -f "$ENGINE_ENV" ] && [ -f "$WEB_ENV" ]; then
  e_sec="$(grep -E '^ENGINE_API_SECRET=' "$ENGINE_ENV" | tail -n1 | cut -d= -f2- || true)"
  w_sec="$(grep -E '^ENGINE_API_SECRET=' "$WEB_ENV" | tail -n1 | cut -d= -f2- || true)"
  if [ -n "$e_sec" ] && [ "$e_sec" = "$w_sec" ]; then
    ok "ENGINE_API_SECRET coincide entre motor y web"
  else
    err "ENGINE_API_SECRET NO coincide entre $ENGINE_ENV y $WEB_ENV"
  fi
fi

echo ""
echo "=== 4. Aislamiento de puertos internos (solo 127.0.0.1) ==="
if command -v ss >/dev/null 2>&1; then
  for port in 8000 3000; do
    lines="$(ss -tlnH "sport = :$port" 2>/dev/null || true)"
    if [ -z "$lines" ]; then
      warn "Puerto $port aún no está escuchando (normal si los servicios no han arrancado)"
    elif echo "$lines" | grep -vqE "127\.0\.0\.1:$port|\[::1\]:$port"; then
      err "Puerto $port expuesto fuera de loopback:\n$lines"
    else
      ok "Puerto $port aislado en loopback (127.0.0.1)"
    fi
  done
else
  warn "Comando ss no disponible; omitiendo chequeo de puertos"
fi

echo ""
echo "=== 5. Salud local del motor (si ya está corriendo) ==="
hcode="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 4 "http://127.0.0.1:8000/health" || echo "000")"
if [ "$hcode" = "200" ]; then
  ok "Motor /health respondió HTTP 200"
else
  warn "Motor /health no respondió (HTTP $hcode). Arranca suite-term-engine.service para validarlo."
fi

echo ""
if [ "$FAIL" -ne 0 ]; then
  echo "Resultado: HAY ERRORES CRÍTICOS. Corrige los [FAIL] antes de pasar a TESTNET/PRODUCTION."
  exit 1
fi
echo "Resultado: Verificación previa correcta."
