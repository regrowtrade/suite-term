# Fase 7 — Estabilización, Precisión Financiera y Refinamiento Operativo

## 1. Resumen y alcance

Sobre la base de Fase 6 y el rediseño UI/UX (`6df489a`, rama `feat/fase-6a-seguridad-financiera`), la **Fase 7** completa las subfases **7A a 7F** enfocadas en exactitud de cálculos financieros, protección de capital, acceso inmediato a cierres en portátiles, consistencia visual, aislamiento de entornos (`SIMULATION / TESTNET / PRODUCTION`) y rendimiento medido.

> **Advertencia obligatoria:** Todas las pruebas de esta entrega se ejecutaron **offline y aisladas** (sin credenciales reales, sin red externa, sin órdenes reales ni base de producción). Estas pruebas **no constituyen por sí solas validación para capital real**; antes de operar en vivo se requiere validación controlada en Binance Testnet/Demo y auditoría operativa supervisada.

---

## 2. Subfases implementadas

### 7A — Precisión financiera
- **Persistencia explícita del riesgo en USDT (`services/engine/entry_profiles.py`, `api_server.py`, `risk_manager.py`, `apps/web/app/lib/engineClient.ts`, `EntryTicket.tsx`, `TicketProfiles.tsx`, `EntrySummary.tsx`):**
  - El contrato de perfiles incorpora `risk_unit: 'PERCENT' | 'USDT'` y `risk_value: number` manteniendo `risk_pct` para compatibilidad retroactiva.
  - Los perfiles legacy que solo contienen `risk_pct` se normalizan automáticamente a `risk_unit='PERCENT'`, `risk_value=risk_pct` sin pérdida de datos ni migraciones destructivas.
  - Un perfil `USDT` conserva `risk_pct=null` y su importe fijo (ej. 25 USDT) al variar el saldo (1.000 → 2.000 → 500 USDT), al duplicar, restaurar, cambiar de símbolo o reiniciar el motor; nunca se convierte silenciosamente a porcentaje.
  - La boleta muestra simultáneamente el valor configurado y su equivalencia en vivo (`Equivale al X % de la cuenta` / `Equivale a X USDT`, o `Saldo sin verificar`), y el diálogo `Review` desglosa **Objetivo configurado**, **Riesgo calculado al gatillo**, **Diferencia por redondeo** y **Costes no incluidos**.
- **VWAP de sesión UTC fiable (`services/engine/binance_service.py`, `api_server.py`, `apps/web/app/lib/chartIndicators.ts`, `PriceLadderChart.tsx`):**
  - `_sync_get_klines` incluye `quote_volume` (`k[7]` de Binance Futures) y `_sync_get_session_klines` (vía `GET /api/klines/{symbol}?session_utc=true`) recupera por paginación el histórico completo desde las `00:00:00 UTC` (en `1m` un día son 1.440 velas = 1 sola llamada adicional de límite 1.500), respetando el peso de la API de Binance.
  - **Método de cálculo:** `Σ(quote_volume) / Σ(base_volume)` cuando las velas con volumen positivo disponen de `quote_volume` fiable de Binance (VWAP ponderado real por volumen cotizado); fallback explícito y documentado a `Σ(((High+Low+Close)/3) × Volumen) / Σ(Volumen)` si faltara `quote_volume`.
  - `SessionVwapEngine` separa el histórico visual del acumulador de sesión UTC, procesa cada vela cerrada una sola vez, sustituye la vela abierta sin duplicar volumen, reinicia exactamente a las `00:00 UTC` y detecta velas faltantes o sesiones incompletas.
  - Estados honestos en la barra del gráfico: **`VWAP sincronizando`**, **`VWAP UTC`** (verificado) y **`VWAP sin verificar`** con botón **`Reintentar`** (jamás dibuja un VWAP incompleto como confirmado).
- **Diferenciación explícita del margen (`binance_service.py`, `engineClient.ts`, `terminal/page.tsx`):**
  - Se expone `maintMargin` en el resumen de cuenta y se sustituye `Disponible X (31%)` por métricas separadas: **`Disponible`** (USDT) y **`Margen usado`** (`initialMargin / marginBalance × 100`), con tooltip explicando billetera, patrimonio, disponible, margen inicial usado, fórmula exacta, margen de mantenimiento, margin ratio de Binance y hora de lectura. Sin datos verificados muestra **`Sin verificar`** / **`—`**, nunca `0 %`.
- **Formateador financiero centralizado (`apps/web/app/lib/financialFormatters.ts`):**
  - Implementa `formatPrice`, `formatQuantity`, `formatCurrency`, `formatPnL`, `formatPercentage`, `formatLeverage`, `formatNotional`, `formatExposure`, `formatRisk`, `formatTimestamp`, `formatDuration`, `precisionFromStep` y `parseUserDecimal` (rechaza entradas ambiguas como `"1,000"` en EN o `"1.000"` en ES en lugar de reinterpretarlas silenciosamente).
  - Selector regional persistente **`ES`** (`81.200,50`) / **`EN`** (`81,200.50`) aplicado de forma homogénea en toda la terminal.

### 7B — Experiencia operativa
- **`ActivePositionBar` (`apps/web/components/terminal/ActivePositionBar.tsx`):**
  - Integrada inmediatamente debajo del gráfico para acceso permanente sin perder de vista el precio.
  - En 1 pata muestra símbolo, lado, apalancamiento, cantidad/promedio, PnL, protección, distancia al gatillo y botones **`25% | 50% | 75% | 100% | Otra | Detalles`**.
  - En 2 patas (Hedge) separa explícitamente la reducción individual de cada pata (`LONG [Reducir]`, `SHORT [Reducir]`), el PnL combinado y los botones **`Gestionar cobertura`** / **`Revisar cierre de ambas`**.
  - Todos los botones abren flujo de revisión en `SafetyCenter` (`position_closer`); ningún cierre se ejecuta en el primer clic. Si no hay posición en el par actual, ofrece chips de acceso rápido a las demás posiciones abiertas.
- **Optimización para portátiles y densidad adaptable (`terminal.css`, `terminal/page.tsx`):**
  - Preferencia persistente de densidad (**`Auto`** / **`Comp.`** / **`Conf.`**). En portátiles (`1366×650`, `1366×700`, `1366×768`, `1440×768`, `1536×864`) en modo `Auto`/`Compacta`, precio, cuenta, emergencia, incidencias, gráfico, `ActivePositionBar`, boleta y `Revisar LONG` conviven en pantalla sin scroll vertical general ni recortes; por debajo de `620 px` de alto o en `Confortable` degrada de forma controlada a scroll vertical fluido.
- **Centro unificado de incidencias (`apps/web/components/terminal/IncidentCenter.tsx`):**
  - Consolida alertas de `SafetyCenter`, `SessionPanel`, `working_entries`, `pending_entries` y posiciones sin proteger en 1 sola línea priorizada (`CRÍTICA` → `ALTA` → `INFO`) con panel lateral detallado (símbolo, cuenta/modo, hora/duración, consecuencia, acción recomendada y botón directo de resolución). Cerrar el panel jamás levanta bloqueos ni marca incidencias como resueltas.
- **Refinamiento de boleta (`EntryTicket.tsx`, `TicketProfiles.tsx`):**
  - Etiqueta visible **`Recompras`** junto a `[0] [1] [2]`, perfil sin duplicación (`[★ Perfil ▾] [⚙]`), indicador explícito de estado del formulario (`Esperando datos`, `Calculando`, `Plan disponible`, `Plan desactualizado`, `Revisión necesaria`, `Enviando`, `Confirmado`, `Resultado incierto`) y tarjeta de gestión directa cuando el par ya tiene posición abierta.

### 7C — Gráfico y móvil
- **Gráfico (`PriceLadderChart.tsx`):** menú persistente de visibilidad por grupo de niveles (`Posiciones`, `Recompras`, `Coberturas`, `Take Profit`, `Liquidación`, `Plan de entrada`, `Órdenes externas`), agrupación anti-solapamiento de etiquetas coincidentes, temporalidad persistente, botones **Centrar precio actual** y **Ajustar a niveles**, marcadores de niveles fuera de rango (`▲ / ▼`), sello honesto de stream desconectado y aviso de divergencia Velas vs Cabecera.
- **Móvil (`terminal/page.tsx`, `terminal.css`):** safe areas (`env(safe-area-inset-bottom)`), controles táctiles `≥ 44 px` en la gestión móvil y cápsula sobre el gráfico (`BTC LONG 10× · +124,00 USDT [Gestionar]`) que abre una hoja inferior accesible delegando reducciones a `SafetyCenter`.

### 7D — Fiabilidad del motor y entorno Testnet/Demo
- **Separación estricta de entornos (`services/engine/config.py`, `database.py`, `risk_manager.py`, `binance_service.py`, `api_server.py`, `TelemetryHeader.tsx`):**
  - **`SIMULATION`**: cartera virtual local, sin escrituras firmadas.
  - **`TESTNET`**: credenciales independientes (`BINANCE_TESTNET_API_KEY` / `BINANCE_TESTNET_SECRET_KEY`), endpoints validados exclusivamente contra `https://demo-fapi.binance.com` o `https://testnet.binancefuture.com` (según documentación oficial vigente de Binance USD-M Futures, incluyendo `/fapi/v1/algoOrder`), base SQLite separada (`hedge_state_testnet.db`), prefijo de cuenta `Testnet-...`, compuerta `ALLOW_TESTNET_TRADING` desactivada por defecto, badge visual `TESTNET` en azul frío y bloqueo en tiempo de ejecución si el cliente apuntara a `fapi.binance.com`.
  - **`PRODUCTION`**: requiere `ALLOW_LIVE_TRADING=true` + credenciales de producción explícitas.
- **Auditoría de 20 escenarios críticos (`services/engine/tests/test_reliability_phase7.py`):** cubre acuse perdido, timeout, doble clic, reinicio tras envío, fill parcial, caída de red en reducción, cobertura disparada al cancelar, orden externa incompatible, cambio de saldo entre preview y execute, límite equity, cambio de modo, precio obsoleto, respuesta parcial del exchange, fallo de escritura SQLite y aislamiento Testnet.

### 7E — Simulación avanzada
- **`simulator.py`, `api_server.py`, `SimulationPanel.tsx`:** añade preset de 1 clic **`Simulación de estrategia`** (`pending_limit=true`, `hedge_mode=true`, `preserve_residual_coverage=true`, `fee_rate=0.0005`, `slippage_bps=5`, `partial_fill_pct=100`), parámetros opcionales `funding_rate_bps` y `latency_ms` desactivados por defecto y bloque explícito de **Condiciones NO simuladas** (sin libro L2, sin funding real de Binance ni liquidación forzosa real).

### 7F — Rendimiento y QA final
- **Optimizaciones aplicadas:** tick raíz en `terminal/page.tsx` reducido de `1 s` a `5 s` (reduciendo ~5× los re-renders periódicos del árbol principal mientras `EngineProvider` mantiene su vigilancia de frescura de `1 s` y el modal `Review` aísla su propia cuenta atrás de `1 s`), más reconciliación inmediata por `visibilitychange` en `useEngineStream.tsx`.

---

## 3. Resultados reales de validación y métricas medidas

| Comprobación | Resultado real |
| --- | --- |
| `services/engine`: `.\.venv\Scripts\python.exe -B test_offline.py` | **190/190 OK** (92,0 s; incluye 14 nuevas pruebas en `test_entry_profiles.py` y `test_reliability_phase7.py`). |
| `apps/web`: `npx --no-install tsc --noEmit` | **0 errores**. |
| `apps/web`: `npm run lint` | **0 errores** (7 advertencias preexistentes sobre `<img>`). |
| Build aislado sin `.env` (`npm run build`) | **12/12 rutas compiladas OK**. |
| `docs/qa/fase-6-equity.cjs` | **6/6 casos OK**. |
| `docs/qa/fase-6-residual.cjs` | **1440 / 768 / 390 px OK**. |
| `docs/qa/fase-7-financial.cjs` | **Aprobado** (15 escenarios VWAP UTC, EMA/SMA, formateadores ES/EN, `parseUserDecimal`, perfiles USDT/legacy). |
| `docs/qa/fase-7-workspace.cjs` | **11/11 resoluciones OK** (`1366×650`, `1366×700`, `1366×768`, `1440×900`, `1536×864`, `1920×1080`, `2560×1440`, `1024×768`, `768×1024`, `390×844`, `360×800`), `overflow=0px`, verificación geométrica y de clicabilidad de `Emergencia y límites`, `Revisar LONG`, `ActivePositionBar 50%` e `IncidentCenter`. |
| `docs/qa/fase-7-mobile.cjs` | **390×844 y 360×800 OK** (hoja inferior desde gráfico, revisión segura en `SafetyCenter`, 5 pestañas, táctiles `≥ 44 px`). |

### Métricas reales medidas de rendimiento (`docs/qa/fase-7-performance.cjs`)
Duración real evaluada en esta entrega: **~20 s totales** (ráfagas de 5 s con 13 snapshots WS por escenario; el mismo script soporta prueba prolongada independiente de 4–8 h con `QA_SOAK_MINUTES=240..480`):

| Posiciones | Mount (ms) | Frames WS | Conexiones WS | HTTP/min | Mutaciones DOM | Delta Heap (KB) | Canvas preservado | Foco boleta preservado |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| 1 posición | 1582 | 13 | 2 | 12 | 115 | +3269 | Sí | Sí |
| 5 posiciones | 868 | 13 | 2 | 12 | 359 | +818 | Sí | Sí |
| 10 posiciones | 860 | 13 | 2 | 12 | 619 | +1606 | Sí | Sí |
| 20 posiciones | 837 | 13 | 2 | 12 | 1112 | +161 | Sí | Sí |

### Capturas de la aplicación (`docs/capturas-fase-7-app/`)
- Portátiles: [1366×650](capturas-fase-7-app/fase7-1366x650.png), [1366×700](capturas-fase-7-app/fase7-1366x700.png), [1366×768](capturas-fase-7-app/fase7-1366x768.png), [Incidencias 1366×768](capturas-fase-7-app/fase7-incidencias-1366x768.png).
- Escritorio: [1440×900](capturas-fase-7-app/fase7-1440x900.png), [Limpio 1440×900](capturas-fase-7-app/fase7-limpio-1440x900.png), [Dos patas 1440×900](capturas-fase-7-app/fase7-dospatas-1440x900.png), [Claro + Testnet 1440×900](capturas-fase-7-app/fase7-claro-testnet-1440x900.png), [Simulador 1440×900](capturas-fase-7-app/fase7-simulador-1440x900.png), [1536×864](capturas-fase-7-app/fase7-1536x864.png), [1920×1080](capturas-fase-7-app/fase7-1920x1080.png), [2560×1440](capturas-fase-7-app/fase7-2560x1440.png).
- Tableta y móvil: [1024×768](capturas-fase-7-app/fase7-1024x768.png), [768×1024](capturas-fase-7-app/fase7-768x1024.png), [390×844](capturas-fase-7-app/fase7-390x844.png), [Hoja móvil 390×844](capturas-fase-7-app/fase7-movil-sheet-390x844.png), [360×800](capturas-fase-7-app/fase7-360x800.png).

---

## 4. Limitaciones conocidas y riesgos pendientes de validación externa

1. **Sin pruebas contra Binance real ni Testnet en vivo:** La integración `TESTNET` está implementada y verificada por contrato/aislamiento offline, pero requiere autorización y credenciales de Binance Futures Testnet/Demo del operador para probar el ciclo completo de `/fapi/v1/order` y `/fapi/v1/algoOrder` en vivo.
2. **Prueba soak de 4–8 horas no corrida en su duración completa:** En esta entrega se midió el benchmark de ~20 s; la prueba prolongada queda lista y reproducible con `QA_SOAK_MINUTES=240` o `480`.
3. **Aproximaciones del simulador:** No reproduce profundidad L2, liquidez de mercado, funding real de Binance ni liquidaciones forzosas/ADL.
4. **No atomicidad Binance ↔ SQLite:** Las lecturas y escrituras contra Binance y SQLite siguen siendo secuenciales; ante cualquier fallo de red o discrepancia el motor conserva la política conservadora `REVIEW` hasta confirmación manual del operador.
