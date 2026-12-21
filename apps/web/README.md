# Regrow Trade Terminal

## Arranque en Linux

Usa Python 3.12 y Node.js 22 o 24 LTS. En Debian o Ubuntu, el módulo de entornos virtuales se instala con `python3-venv`. Separa las variables de [`.env.example`](../../.env.example) entre `services/engine/.env` y `apps/web/.env.local`. Genera dos secretos independientes (`openssl rand -hex 32`): uno para `NEON_AUTH_COOKIE_SECRET` y uno para `ENGINE_API_SECRET`, compartido solo entre Next.js y FastAPI.

Configura `NEON_AUTH_BASE_URL` y `DATABASE_URL` con una rama de pruebas de Neon que tenga Auth habilitado. En una base vacía de pruebas, inicializa las tablas con `npx drizzle-kit push` desde `apps/web`. Si ya existe el journal y vas a habilitar la sincronización, haz una copia y aplica la migración aditiva con `.venv/bin/python migrate_neon.py` desde `services/engine`, con `DATABASE_URL` configurada.

Identifica tu usuario en Neon Auth y configura su **ID** en `ENGINE_OPERATOR_USER_ID`. Solo ese usuario puede acceder al motor; los demás usuarios autenticados tienen acceso a su propio journal. Tras actualizar desde una versión anterior tendrás que iniciar sesión de nuevo: las cookies de Auth ahora están en el dominio de la web.

Desde la raíz del repositorio, en dos terminales:

```bash
cd services/engine
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python api_server.py
```

```bash
cd apps/web
npm ci
npm run dev -- --hostname 127.0.0.1
```

Abre `http://localhost:3000/terminal`, usando el mismo origen configurado en `APP_ORIGIN`. Con `ALLOW_LIVE_TRADING=false` no se envían órdenes a Binance. Puedes usar `DRY_RUN_BALANCE` para calcular entradas de prueba; la cotización y los filtros siguen dependiendo de los datos públicos de Binance.

El Radar consulta velas de un minuto y evalúa cada símbolo como máximo una vez por minuto. Si Binance limita las consultas, el Radar espera antes de reanudar el escaneo.

## Operación continua

- Ejecuta un solo worker de FastAPI, con los dos procesos supervisados. Para la web usa `npm run build` y `npm run start -- --hostname 127.0.0.1`.
- Mantén FastAPI en la red privada. Si publicas Next.js con HTTPS, configura `APP_ORIGIN`, autoriza el dominio en Neon Auth y expón solo `/ws/stream` por WSS desde el proxy inverso; configura esa URL en `ENGINE_WS_URL`. Evita registrar el encabezado `Sec-WebSocket-Protocol`, que contiene el ticket de conexión de un solo uso.
- Ubica `ENGINE_DB_PATH` en disco persistente. Incluye SQLite en las copias de seguridad y prueba su restauración. Supervisa `/health` de forma privada: revisa `watchdog`, el número de entradas pendientes y la antigüedad del evento más viejo en `journal_sync`.
- Si una orden requiere revisión manual, comprueba su ID en Binance y verifica posición y protecciones antes de confirmarla en `/terminal`. Si la respuesta es indeterminada, el motor no vuelve a enviar la entrada.
- Si la cola del journal se detiene, corrige el problema de la primera operación pendiente. Se reintenta en orden con una espera de hasta cinco minutos. Si estabas usando el destino implícito de la versión vieja, revisa la cola y vincula explícitamente la cuenta correcta antes de reanudar la sincronización.
