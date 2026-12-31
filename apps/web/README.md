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

## Gestión de salida en `/terminal`

Las opciones de **Entrada → Auto-proteger** y **Proteger** se activan por operación al crear la protección. Las protecciones anteriores conservan su configuración. En simulación se opera sobre una cartera virtual local persistida en SQLite (aislada de Binance), con configuración opcional de órdenes LIMIT pendientes hasta cruce, Hedge Mode virtual de dos patas, trailing, descarga en break even con rearme, desmonte virtual, comisiones, deslizamiento y llenados parciales.

- **Trailing asistido.** Sin recompras ejecutadas, el motor sigue el mejor precio observado. A +1,2R propone una cobertura a +1R y después mantiene una distancia de 0,2R. R se fija con el precio de entrada y el gatillo inicial. El monitor consulta el precio cada tres segundos aproximadamente y puede perder movimientos entre lecturas.
- **Pausa por reemplazo.** La línea de propuesta no es una orden enviada. Binance no permite modificar de forma atómica esta orden condicional. El motor espera el ajuste manual en Binance. Verifica en **Posiciones activas** la cantidad y el gatillo. Para reanudar, el motor debe confirmar que la orden anterior está cancelada sin ejecución y encontrar una única `STOP_MARKET` de apertura contraria con el precio, cantidad y tipo de referencia indicados. Para una base LONG, la cobertura es SELL/SHORT; para SHORT, BUY/LONG. El TP existente y las recompras siguen pudiendo ejecutarse durante la pausa. Una vez confirmado el trailing, se retiran las recompras y el TP gestionado por la terminal. Si aparece la pata contraria se retira igualmente ese TP.
- **Descarga en break even.** El motor toma `breakEvenPrice` de la pata en Binance y estima la comisión de salida con la tarifa taker. Al alcanzar el umbral en el libro, comprueba la cobertura y las cantidades, cancela los saldos de recompra, relee las ejecuciones y envía una límite FOK por el exceso confirmado sobre la base. Una FOK exige ejecución completa inmediata. Si expira sin ejecución, intenta reponer los saldos cancelados y espera al menos 30 segundos antes de volver a intentarlo. El umbral económico es una estimación.
- **Rearme.** Al confirmar la base restante, el motor reconstruye las recompras con su promedio, distancia y número de niveles. Conserva la cobertura existente si coincide en cantidad y respeta el riesgo sin dispararse antes del último nivel. Si requiere sustituirla, pausa y avisa. La cobertura se dimensiona para el grid completo y puede superar la posición mientras falten niveles por ejecutar. El trailing queda inactivo tras la primera recompra de la operación.

Si aparece **Orden sin confirmar**, revisa el identificador en Binance. El motor conserva la intención en SQLite y vuelve a consultar su estado sin duplicar el envío. No operes simultáneamente el mismo símbolo desde otro cliente. Si aparece **Revisión necesaria**, comprueba ambas patas, el TP, la cobertura y las recompras directamente en Binance.

## Operación continua

- Ejecuta un solo worker de FastAPI, con los dos procesos supervisados. Para la web usa `npm run build` y `npm run start -- --hostname 127.0.0.1`.
- Mantén FastAPI en la red privada. Si publicas Next.js con HTTPS, configura `APP_ORIGIN`, autoriza el dominio en Neon Auth y expón solo `/ws/stream` por WSS desde el proxy inverso; configura esa URL en `ENGINE_WS_URL`. Evita registrar el encabezado `Sec-WebSocket-Protocol`, que contiene el ticket de conexión de un solo uso.
- Ubica `ENGINE_DB_PATH` en disco persistente. Incluye SQLite en las copias de seguridad y prueba su restauración. Supervisa `/health` de forma privada: revisa `watchdog`, el número de entradas pendientes y la antigüedad del evento más viejo en `journal_sync`.
- Si una orden requiere revisión manual, comprueba su ID en Binance y verifica posición y protecciones antes de confirmarla en `/terminal`. Si la respuesta es indeterminada, el motor no vuelve a enviar la entrada.
- Si la cola del journal se detiene, corrige el problema de la primera operación pendiente. Se reintenta en orden con una espera de hasta cinco minutos. Si estabas usando el destino implícito de la versión vieja, revisa la cola y vincula explícitamente la cuenta correcta antes de reanudar la sincronización.

## Entornos de ejecución y precisión operativa (Fase 7)

- **Separación estricta de entornos (`EXECUTION_ENV`):**
  - `SIMULATION`: cartera virtual local aislada en SQLite con perfil rápido **Simulación de estrategia** (LIMIT pendiente, Hedge Mode virtual de 2 patas, cobertura residual, comisiones y deslizamiento configurables).
  - `TESTNET`: requiere `BINANCE_TESTNET_API_KEY`, `BINANCE_TESTNET_SECRET_KEY` y `ALLOW_TESTNET_TRADING=true`; usa exclusivamente `https://demo-fapi.binance.com` o `https://testnet.binancefuture.com`, base SQLite separada (`hedge_state_testnet.db`) e identificación visual `TESTNET`.
  - `PRODUCTION`: requiere `ALLOW_LIVE_TRADING=true` y credenciales de producción explícitas.
- **Precisión financiera:** los perfiles de boleta persisten `risk_unit` (`PERCENT` | `USDT`) y `risk_value` manteniendo compatibilidad retroactiva con perfiles legacy; el VWAP de sesión UTC pagina el historial desde las `00:00 UTC` e informa explícitamente si está sincronizando o sin verificar; los importes usan formato regional configurable (`ES` / `EN`) y separan explícitamente **Disponible** y **Margen usado**.
- **Documentación y QA:** consulta [`docs/fase-7.md`](../../docs/fase-7.md) y los scripts offline en `docs/qa/fase-7-*.cjs`.
