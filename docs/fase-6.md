# Fase 6 — Seguridad financiera, Professional Trading Workspace y Simulación avanzada

## Estado

Implementadas y validadas de forma aislada (offline y sin cuentas reales) las subfases **6A a 6F** sobre la rama `feat/fase-6a-seguridad-financiera`. La validación en Binance real, Neon y entorno de producción controlado queda pendiente bajo supervisión del operador.

## 6A — Seguridad financiera

- **Asistente de cobertura residual (`position_closer.py`, `SafetyCenter.tsx`, `engineClient.ts`):**
  - `inspect()` y `settle()` exponen un bloque `residual` estructurado con datos estrictamente observados en Binance frente al plan registrado (`observed_algo`, `registered_qty`, `registered_trigger`, `remaining_qty`, `required_qty`, `excess_qty` y `excess_source`, `open_rebuys`, `open_tp`, `blockers`, `checked_at`), sin inventar datos faltantes.
  - Cuando existe cobertura residual en `REVIEW`, la barra permanente de `SafetyCenter` mantiene un aviso persistente con los símbolos afectados y acceso directo al asistente.
  - Dentro del diálogo se muestran datos observados vs. registrados, lista exacta de bloqueos pendientes de resolver en Binance, pasos seguros numerados y botones para actualizar la lectura o reconciliar sin reenviar cierres ni retirar protección automáticamente.
- **Estados de sesión (`SessionPanel.tsx`):**
  - Distingue ausencia de límites de sesión frente a límites configurados y bloqueos activos.
  - Etiqueta la métrica histórica como **Variación de billetera** (incluye movimientos externos, comisiones y financiación; excluye PnL flotante).
- **Control independiente de equity real y simulado (`risk_manager.py`, `binance_service.py`, `api_server.py`, `EQUITY_LOSS_REPORT.md`):**
  - `limits.equity_loss` es opcional e independiente de `daily_loss`.
  - En simulación calcula la pérdida en `Decimal` desde una línea base explícita (`INICIAR EQUITY`) ligada a la generación de cartera.
  - En modo real consulta `GET /fapi/v2/account` (`marginBalance` exacto en modo single-asset USDT) y `GET /fapi/v1/income` paginado por ventana temporal sin el parámetro deprecado `page`. Descuenta únicamente flujos externos `TRANSFER` en `USDT` (`adjusted_baseline = baseline + net_external_flow`) sin duplicar `REALIZED_PNL`, `COMMISSION` ni `FUNDING_FEE`.
  - Comportamiento `fail-closed` a `incomplete` (bloqueando entradas y rearmes) ante modo `multiAssetsMargin=true`, activos distintos de USDT, tipos de ingreso no clasificables, retiros que igualen o superen la base, truncamiento de paginación o cualquier fallo de lectura.
- **Tolerancia previa de cotización MARKET (`market_tolerance.py`, `api_server.py`, `EntryTicket.tsx`):**
  - Desactivada por defecto (`market_tolerance_bps: null`). Solo habilitable explícitamente en órdenes `MARKET` con `Auto-proteger` activo (máx. 100 bps, solo movimiento favorable, cotización fresca `<= 5 s`).
  - Reevalúa nocional bruto, mínimo nocional, límites de exposición y margen antes de enviar (usando el precio conservador más alto en `SHORT` cuando la cotización favorable incrementa nocional/margen).
  - La revisión exige aceptación explícita advirtiendo que una orden `MARKET` nunca garantiza precio final ni limita deslizamiento real; si el fill difiere del aprobado, `protection.py` conserva la cobertura de un solo nivel sin recompras y deja la entrada en `REVIEW`.
- **Recuperación endurecida (`_verified_recovered_protection` en `api_server.py`):**
  - Contrasta plan, orden, posición, recompras y exige exactamente un único algo compatible (`len(algos) == 1`); ante stops duplicados, discrepancias o fallo de lectura pasa a `REVIEW` sin cancelar ni reenviar. Las consultas REST siguen siendo secuenciales (no atómicas).

## 6B — Professional Trading Workspace

- Layout desktop contenido en `100dvh` (`MainShell.tsx`, `terminal/page.tsx`, `terminal.css`) sin scroll vertical general habitual y con scroll interno por panel.
- Cabecera compacta, barra permanente de emergencia (`SafetyCenter`), barra financiera y sesión.
- Distribución de 3 columnas: Watchlist izquierda, gráfico principal centro (visible por defecto en primera visita respetando `localStorage`) + panel inferior con pestañas, y boleta derecha.
- Divisores redimensionables por puntero y teclado (`role="separator"`, flechas `←/→/↑/↓` y `Inicio` para restablecer), con persistencia y mínimos útiles.
- Pestañas inferiores implementadas: **Posiciones**, **Abiertas**, **Condicionales**, **Plan**, **Historial**, **Diario**, **Sesión**, **Actividad** (`EngineActivityPanel.tsx`) y **Simulador** (en modo simulación).
- Tabla compacta de posiciones (`LivePositionsPanel.tsx`) con encabezado fijo, filtros, ordenación, columnas configurables persistentes, acciones de reducción por pata y desglose verificable para dos patas (`LONG + SHORT`: PnL individual, PnL combinado, exposición bruta y neta).

## 6C — Ejecución rápida

- Boleta compacta (`EntryTicket.tsx`) con controles rápidos y sección **Avanzado** bajo demanda (distancia, referencia Mark/Last, trailing/descarga, tolerancia MARKET).
- Perfiles integrados en la boleta (`TicketProfiles.tsx`, `entry_profiles.py`): selector rápido, perfil predeterminado (`default_id`), duplicar, actualizar, eliminar con confirmación, indicador **Modificado** y botón **Restaurar**.
- Riesgo objetivo configurable en **`%`** o **`USDT`** (`risk_usdt` validado por el backend en `_compute_entry_plan` y `entry_summary`, con techo del 50 % del saldo y sujeto a todos los límites del motor).
- Al cambiar de símbolo se conservan parámetros operativos y se limpian precios, gatillos, propuestas y confirmaciones; al cambiar de dirección (`LONG ↔ SHORT`) se invalidan gatillos y propuestas incompatibles.
- El clic en el gráfico únicamente propone un nivel en la boleta y nunca envía órdenes.

## 6D — Mercado y personalización

- Watchlist lateral (`MarketWorkspace.tsx`) con búsqueda (`/`), sugerencias de catálogo USDT, favoritos y listas personalizadas persistentes en `localStorage`, reordenación por teclado y pestaña **Radar** reutilizando el escáner del motor.
- Gráfico (`PriceLadderChart.tsx`, memoizado con `React.memo`): indicadores configurables y persistentes (**Volumen**, **EMA**, **SMA** y **VWAP de sesión UTC** con reinicio diario UTC), referencias **Last / Mark**, liquidación cuando está disponible, visibilidad de líneas de niveles, **Reset zoom**, maximizar/restaurar y `ResizeObserver` sin recrear el canvas ante ticks de reloj.
- Workspaces **Estándar** (2 columnas amplias con selector desplegable `BTCUSDT Perp ▾`), **Watchlist** (3 columnas con panel acoplado, atajo `F`) y **Gestión**.
- Navegación móvil dedicada de 5 pestañas táctiles (`Mercado`, `Gráfico`, `Operar`, `Posiciones`, `Más`) con emergencia, modo y conexión siempre visibles.
- Tema oscuro (Grafito) y claro (Papel) conformes a `design.md`.

## 6E — Simulación avanzada aislada

- `simulator.py` mantiene aislamiento absoluto (nunca importa `binance_service` ni escribe fuera de SQLite `sim:state`) y añade configuración vía `PUT /api/simulation/config` y `SimulationPanel.tsx`:
  - **Órdenes LIMIT pendientes hasta cruce válido** (`pending_limit`) con reserva de margen y cancelación directa (`POST /api/simulation/orders/{id}/cancel`).
  - **Hedge Mode virtual de dos patas** (`hedge_mode`) donde la cobertura al gatillo abre la pata contraria en lugar de cerrar como stop, con exposición neta/bruta y PnL coherentes.
  - **Desmonte virtual** reutilizando `strategy.py` mediante los endpoints `/api/hedge/preview`, `/api/hedge/start` y `DELETE /api/hedge/{symbol}` en modo simulación.
  - **Trailing virtual** (`+1,2R → +1R`, seguimiento a `0,2R`) y **descarga en break even con rearme** (`unload`).
  - **Reducción parcial con cobertura residual** (`preserve_residual_coverage`) y reconciliación virtual (`POST /api/simulation/residual/{symbol}/sync`).
  - **Comisiones**, **deslizamiento (bps)** y **llenados parciales por tick (%)** configurables.
- Aproximaciones documentadas en la UI: evaluación periódica (~3 s) sobre cotizaciones públicas sin libro L2, sin funding y sin liquidación forzosa del exchange.

## 6F — Validaciones ejecutadas y capturas

| Comprobación | Resultado |
| --- | --- |
| `services/engine`: `.\.venv\Scripts\python.exe -B test_offline.py` | **173/173** pruebas aprobadas (incluye equity real y simulado, tolerancia MARKET, cobertura residual, riesgo en USDT, `default_id` de perfiles y simulación avanzada). Persiste aviso de deprecación de Starlette sobre `httpx`. |
| `apps/web`: `npx --no-install tsc --noEmit` | Aprobado (0 errores). |
| `apps/web`: `npm run lint` | Aprobado (0 errores; 7 advertencias preexistentes sobre `<img>`). |
| Build aislado de Next.js sin `.env` (copia temporal con variables ficticias) | Aprobado (`next build --webpack`, 12/12 rutas generadas). |
| `docs/qa/fase-6-equity.cjs` | 6/6 casos aprobados (simulación y real). |
| `docs/qa/fase-6-residual.cjs` | Aprobado en 1440, 768 y 390 px (preview, aviso persistente, `REVIEW`, `blockers`, reconciliación sin envío). |
| `docs/qa/fase-4.cjs` | Aprobado en 1440, 768 y 390 px (regresión de sesión, límites y simulación). |
| `docs/qa/fase-6-workspace.cjs` (aplicación implementada) | Aprobado en los **8 viewports** con `overflow=0px`: `1366x768` (1242 ms), `1440x900` (982 ms), `1920x1080` (816 ms), `2560x1440` (717 ms), `1024x768` (750 ms), `768x1024` (652 ms), `390x844` (673 ms) y `360x800` (681 ms). Verificados: 5 posiciones, dos patas, trailing, cobertura residual, orden externa, ejecución parcial, revisión pendiente, desconexión, límite equity, vacío, simulación avanzada, preservación del canvas del gráfico durante ticks de reloj, divisores por teclado, concentración, tema claro y navegación móvil. |

### Capturas

- **Aplicación implementada (`docs/capturas-fase-6-app/`):**
  - Escritorio: [1366x768](capturas-fase-6-app/app-1366x768.png), [1440x900](capturas-fase-6-app/app-1440x900.png), [1920x1080](capturas-fase-6-app/app-1920x1080.png), [2560x1440](capturas-fase-6-app/app-2560x1440.png), [1024x768](capturas-fase-6-app/app-1024x768.png).
  - Variantes de vista: [Concentración](capturas-fase-6-app/app-concentracion-1440x900.png), [Tema claro](capturas-fase-6-app/app-claro-1440x900.png), [Simulador avanzado](capturas-fase-6-app/app-simulador-1440x900.png).
  - Tableta y móvil: [768x1024](capturas-fase-6-app/app-768x1024.png), [390x844 Gráfico](capturas-fase-6-app/app-390x844.png), [390x844 Operar](capturas-fase-6-app/app-movil-operar-390x844.png), [360x800](capturas-fase-6-app/app-360x800.png).
- **Prototipo visual aprobado (`docs/capturas-fase-6/`):** conservado como referencia original (`prototipo-fase-6.html`), separado de las capturas de la aplicación implementada.

## Limitaciones reales vigentes

- Ninguna prueba de esta fase se ejecutó contra credenciales reales, cuentas reales de Binance Futures ni base de datos de producción.
- El control de equity real depende de la propagación y consistencia de `GET /fapi/v1/income` en Binance, requiere modo single-asset USDT (`multiAssetsMargin=false`) y sus lecturas de cuenta e historial son secuenciales (no atómicas).
- Una orden `MARKET` con tolerancia previa habilitada nunca garantiza precio final ni limita deslizamiento de ejecución; ante fill divergente el motor aplica cobertura conservadora de un solo nivel y deja la operación en `REVIEW`.
- No existe transacción atómica entre Binance y SQLite ni sustitución atómica de órdenes condicionales Algo en Binance; las discrepancias requieren verificación manual del operador.
