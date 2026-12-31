# Guía de Despliegue — Suite-Term (BitLaunch + `systemd` + Caddy)

Arquitectura seleccionada: **VPS Linux todo-en-uno** en **BitLaunch** (pagado con cripto USDT/BTC/ETH), servicios nativos con **`systemd`** y reverse proxy **Caddy** con HTTPS/WSS automático sobre **dominio propio** (Namecheap o Porkbun).

> [!IMPORTANT]
> **Nunca** despliegues este proyecto en servidores de EE. UU. ni expongas el puerto `8000` (FastAPI) directamente a internet.
> El arranque inicial siempre debe hacerse en **`EXECUTION_ENV=SIMULATION`**, luego validar **`TESTNET`** y solo al final evaluar **`PRODUCTION`**.

---

## 1. Preparar VPS y dominio

### 1.1 VPS en BitLaunch
1. Crea cuenta y recarga saldo en **USDT / BTC / ETH** (deja saldo extra o recordatorio: los pagos cripto no se renuevan automáticamente).
2. Despliega un servidor **Ubuntu 24.04 LTS** con mínimo **2 vCPU, 4 GB RAM, 40 GB SSD**:
   - **Opción recomendada para menor latencia a Binance Futures:** Tokio (`nrt` vía Vultr).
   - **Opción alternativa en Europa:** Frankfurt o Ámsterdam.
   - **Evita:** cualquier región de EE. UU. o Reino Unido.
3. Añade tu **llave SSH pública** durante la creación.
4. Guarda la **IPv4 estática** asignada (servirá luego para el registro DNS y para la whitelist de API Keys de Binance).

### 1.2 Dominio propio (Namecheap o Porkbun)
- **Namecheap:** recarga saldo con USDT/BTC/ETH vía BitPay o BTCPay.
- **Porkbun:** pago directo en cripto (ej. USDC) vía Coinbase Commerce.
- Crea un registro DNS tipo **`A`**:
  - **Host / Nombre:** `terminal` (o `@` si usarás el dominio raíz)
  - **Valor:** `<IPv4_DEL_VPS>`
  - **TTL:** automático o 300 s

---

## 2. Verificación obligatoria de IP (antes de subir claves)

Conéctate por SSH al VPS y verifica que Binance Futures **no** bloquee la IP (`HTTP 451`):

```bash
curl -I https://fapi.binance.com/fapi/v1/time
curl -I https://demo-fapi.binance.com/fapi/v1/time
```

Ambos deben responder **`HTTP/2 200`** (o `HTTP/1.1 200 OK`).
Si alguno devuelve **`451`**, destruye la instancia y crea otra en una región distinta **antes** de continuar.

---

## 3. Preparar el servidor (Ubuntu 24.04)

```bash
# Actualizar sistema e instalar dependencias base
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl unzip sqlite3 ufw python3 python3-venv python3-pip \
  debian-keyring debian-archive-keyring apt-transport-https gnupg

# Instalar Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# Instalar Caddy (TLS automático)
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy

# Firewall: solo SSH, HTTP y HTTPS (3000 y 8000 permanecen privados en 127.0.0.1)
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable

# Crear usuario sin privilegios y directorios persistentes
sudo useradd --system --home-dir /opt/suite-term --shell /usr/sbin/nologin suiteterm
sudo mkdir -p /opt/suite-term /var/lib/suite-term /var/backups/suite-term /var/log/caddy
sudo chown -R suiteterm:suiteterm /opt/suite-term /var/lib/suite-term
sudo chown caddy:caddy /var/log/caddy
```

---

## 4. Clonar código e instalar dependencias

```bash
sudo -u suiteterm git clone <URL_DE_TU_REPO> /opt/suite-term
cd /opt/suite-term

# Motor Python
sudo -u suiteterm python3 -m venv services/engine/.venv
sudo -u suiteterm services/engine/.venv/bin/pip install --upgrade pip
sudo -u suiteterm services/engine/.venv/bin/pip install -r services/engine/requirements.txt

# Web Next.js
cd /opt/suite-term/apps/web
sudo -u suiteterm npm ci
```

---

## 5. Configurar variables de entorno (`SIMULATION` primero)

Genera secretos fuertes (mínimo 32 caracteres):

```bash
openssl rand -hex 32   # para ENGINE_API_SECRET
openssl rand -hex 32   # para NEON_AUTH_COOKIE_SECRET
```

### 5.1 `/opt/suite-term/services/engine/.env`
```env
EXECUTION_ENV=SIMULATION
DRY_RUN=true
DRY_RUN_BALANCE=1000
ALLOW_TESTNET_TRADING=false
ALLOW_LIVE_TRADING=false

ENGINE_HOST=127.0.0.1
ENGINE_PORT=8000
ENGINE_API_SECRET=<MISMO_SECRETO_COMPARTIDO>
ENGINE_DB_PATH=/var/lib/suite-term/hedge_state.db
```

### 5.2 `/opt/suite-term/apps/web/.env.local`
```env
DATABASE_URL=<TU_NEON_POSTGRES_URL>
NEON_AUTH_BASE_URL=<TU_NEON_AUTH_URL>
NEON_AUTH_COOKIE_SECRET=<SECRETO_NEON_AUTH_32+_CHARS>
APP_ORIGIN=https://terminal.tudominio.com
ENGINE_API_URL=http://127.0.0.1:8000
ENGINE_API_SECRET=<MISMO_SECRETO_COMPARTIDO>
ENGINE_OPERATOR_USER_ID=<TU_USER_ID_EN_NEON_AUTH>
ENGINE_WS_URL=wss://terminal.tudominio.com/ws/stream
```

Protege ambos archivos:

```bash
sudo chown suiteterm:suiteterm /opt/suite-term/services/engine/.env /opt/suite-term/apps/web/.env.local
sudo chmod 600 /opt/suite-term/services/engine/.env /opt/suite-term/apps/web/.env.local
```

Compila la web en producción:

```bash
cd /opt/suite-term/apps/web
sudo -u suiteterm npm run build
```

---

## 6. Configurar Caddy y `systemd`

```bash
# Caddy
sudo cp /opt/suite-term/deploy/Caddyfile /etc/caddy/Caddyfile
# Configura APP_DOMAIN en systemd override de Caddy
sudo mkdir -p /etc/systemd/system/caddy.service.d
printf "[Service]\nEnvironment=APP_DOMAIN=terminal.tudominio.com\n" | sudo tee /etc/systemd/system/caddy.service.d/domain.conf
sudo caddy validate --config /etc/caddy/Caddyfile --envfile <(echo "APP_DOMAIN=terminal.tudominio.com")
sudo systemctl reload caddy

# Servicios suite-term
sudo cp /opt/suite-term/deploy/systemd/suite-term-engine.service /etc/systemd/system/
sudo cp /opt/suite-term/deploy/systemd/suite-term-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now suite-term-engine suite-term-web
```

Verifica estado y logs:

```bash
sudo systemctl status suite-term-engine suite-term-web caddy
sudo journalctl -u suite-term-engine -n 50 --no-pager
```

Ejecuta el script de verificación previa:

```bash
sudo chmod +x /opt/suite-term/deploy/preflight-check.sh /opt/suite-term/deploy/backup-sqlite.sh
sudo /opt/suite-term/deploy/preflight-check.sh /opt/suite-term
```

---

## 7. Respaldos diarios automáticos de SQLite

Añade al `crontab` de `root` (`sudo crontab -e`):

```cron
15 3 * * * /opt/suite-term/deploy/backup-sqlite.sh >> /var/log/suite-term-backup.log 2>&1
```

Prueba una ejecución manual y verifica que genera el `.db.gz`:

```bash
sudo /opt/suite-term/deploy/backup-sqlite.sh
sudo ls -lh /var/backups/suite-term/
```

---

## 8. Progresión segura: `SIMULATION` → `TESTNET` → `PRODUCTION`

1. **`SIMULATION`:** abre `https://terminal.tudominio.com`, inicia sesión en Neon Auth, verifica que el WebSocket (`WSS`) conecte, el gráfico muestre velas y 5+ decimales en activos `< 1 USDT`, y prueba una entrada virtual.
2. **`TESTNET` (Binance Futures Demo):**
   - Crea claves API solo de Testnet en Binance Demo (`https://demo.binance.com`).
   - En `/opt/suite-term/services/engine/.env`:
     ```env
     EXECUTION_ENV=TESTNET
     DRY_RUN=false
     BINANCE_TESTNET_API_KEY=<CLAVE_TESTNET>
     BINANCE_TESTNET_SECRET_KEY=<SECRETO_TESTNET>
     BINANCE_TESTNET_FAPI_URL=https://demo-fapi.binance.com
     ALLOW_TESTNET_TRADING=true
     ENGINE_DB_PATH=/var/lib/suite-term/hedge_state_testnet.db
     ```
   - Reinicia: `sudo systemctl restart suite-term-engine`.
   - Comprueba el badge **`TESTNET`** en la cabecera y ejecuta un ciclo completo de entrada, protección, reducción y cierre.
3. **`PRODUCTION` (solo tras validar Testnet):**
   - Crea API Key en Binance Futures **sin permisos de retiro** y con **IP Whitelist restringida exclusivamente a la IPv4 del VPS**.
   - Usa una base SQLite dedicada (`/var/lib/suite-term/hedge_state.db`).
   - Empieza con capital pequeño y verifica `deploy/preflight-check.sh` antes de activar `ALLOW_LIVE_TRADING=true`.
   - Asegúrate de añadir el origen `https://terminal.tudominio.com` en tu panel de **Neon Auth** (Trusted Origins / Redirect URLs).

---

## 9. Actualizar la aplicación más adelante

```bash
cd /opt/suite-term
sudo -u suiteterm git pull
sudo -u suiteterm services/engine/.venv/bin/pip install -r services/engine/requirements.txt
cd /opt/suite-term/apps/web && sudo -u suiteterm npm ci && sudo -u suiteterm npm run build
sudo systemctl restart suite-term-engine suite-term-web
```
