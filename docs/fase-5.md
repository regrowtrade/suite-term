# Fase 5 · Rendimiento, controles de riesgo y validación integral

## Resultado

Se validó `suite-term` en local, con FastAPI, SQLite temporal, React y Chrome. El motor de prueba utiliza datos de mercado ficticios, credenciales vacías y `ALLOW_LIVE_TRADING=false`. La validación en Binance, Neon y producción queda pendiente. Ninguna prueba requiere activar el modo real.

## Lecturas de pantalla

En **Mercado → Diagnóstico de lecturas** se pueden consultar los contadores acumulados del proceso desde el arranque. `GET /api/state` y las instantáneas del WebSocket incluyen `display_reads.quotes` y `display_reads.orders` con consultas iniciadas (`loads`), reutilizaciones (`hits`), solicitudes que se sumaron a otra en curso (`joined`), fallos (`failures`) y consultas pendientes (`pending`). Estos datos solo miden las rutas agrupadas. El diagnóstico puede ir una instantánea por detrás del panel.

| Lectura | Comportamiento |
| --- | --- |
| Cotizaciones | Una consulta agrupa el símbolo seleccionado, posiciones y accesos rápidos, hasta 16 símbolos. Se eliminó la segunda consulta periódica a `/ticker`. El motor comparte la lista pública entre pestañas y el simulador hasta 1,5 s desde el inicio de la llamada. Revalida la hora de cada precio al entregarlo. |
| Órdenes | El motor agrupa por contexto y símbolo hasta 2,5 s, con capacidad para 16 consultas simultáneas. El contexto incluye cuenta o modo, identificador del motor y jornada UTC. El panel descarta respuestas de otro contexto. Al finalizar una operación protegida se invalidan la caché de órdenes y la vigencia de la telemetría. |
| Navegador | Las lecturas de cotizaciones y órdenes se programan 4 y 6 s después de la respuesta, respectivamente. Tras un fallo el intervalo se duplica hasta 30 s. Tiempo de espera por lectura: 10 s. Al ocultar la pestaña se interrumpen esos sondeos y las velas; se reanudan al volver. El canal de telemetría del motor se mantiene. |
| Vigencia | Cotizaciones menores de 10 s; cuenta y órdenes menores de 12 s. La web tolera hasta 1,5 s de adelanto. Una lectura fallida conserva el estado de error durante el reintento. Los relojes deben estar sincronizados. |

Las comprobaciones para autorizar, ejecutar, reducir y reconciliar operaciones reales conservan sus consultas independientes. Las escrituras nunca se reintentan con el mecanismo de lectura. El centro de órdenes exige una orden propia vigente y coherente al confirmar la cancelación. Un cambio de sesión retira la confirmación anterior.

### Prueba de concurrencia

Con dobles de Binance, 20 lectores simultáneos de precios con dos selecciones distintas produjeron **1 consulta** y 19 solicitudes agrupadas. Otras 20 solicitudes simultáneas del mismo símbolo y contexto produjeron **1 lote de 4 lecturas** de órdenes y 19 solicitudes agrupadas. Las cuatro lecturas corresponden a órdenes normales y condicionales, abiertas e históricas. La prueba cuenta invocaciones; el ahorro efectivo depende de símbolos, actividad y simultaneidad. No se midió latencia de producción.

Referencias oficiales consultadas: [precios y pesos de mercado](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data), [órdenes, modos de posición y pesos](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/trade) y [límites de solicitudes](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/general-info).

## Cambios financieros y de persistencia

- **Pérdida de sesión:** `daily_loss` bloquea entradas y rearmes al **alcanzar** el umbral. Se conserva la variación de saldo desde la línea base UTC, incluidos movimientos de billetera y excluido el PnL flotante. El reinicio explícito sigue siendo posible y se registra. El cambio de jornada invalida propuestas pendientes.
- **Reserva:** en el rearme se comprueba el saldo disponible y el apalancamiento del símbolo. El margen adicional estimado incluye los niveles posteriores a la posición base y la cobertura al gatillo. El cálculo es conservador y puede volver a reservar margen ya retenido por Binance en un rearme parcial. Los límites de entrada dejan disponibles las reducciones y cierres, sujetos a sus comprobaciones propias. Las órdenes previamente aceptadas pueden ejecutarse.
- **Entradas:** se contrasta el saldo del plan con la lectura actual y se rechazan identificadores ya contabilizados, incluso después de un reinicio o cambio de modo. La recuperación de una entrada real conserva el flujo de reconciliación previo. Se añade un índice SQLite sobre `session_entries.client_id` al inicializar la base.
- **Cartera virtual:** el disponible descuenta margen de la posición y de las recompras pendientes, más la cobertura prevista. La comprobación de entrada incluye la comisión inicial. El riesgo abierto contempla también las recompras pendientes. Una cobertura local incoherente deja la cartera sin verificar. Se conservan hasta 200 órdenes finalizadas, todas las abiertas y las últimas 200 operaciones cerradas.
- **Cotizaciones virtuales:** el precio inicial de valoración es el del plan y se identifica como tal hasta recibir una cotización pública. Se descartan precios caducados, adelantados fuera de tolerancia, repetidos o anteriores al último procesado. Una valoración caducada bloquea nuevas entradas. El cierre exige una cotización pública vigente del símbolo. `simulation` incorpora `oldest_price_at`, `awaiting_quotes` y `stale_symbols`.
- **Cierre:** se comprueban identidad de entrada, cantidad, promedio y precio de la propuesta. Para cierre de cuenta también se comprueba el conjunto de posiciones. Ante cambios, se rechaza la ejecución y se exige una nueva revisión. La propuesta incluye `entry_fee` proporcional y `estimated_fee` de salida. El neto incluye ambas. La comisión de entrada ya se pagó al abrir y no se descuenta dos veces del saldo.
- **Atomicidad local:** las modificaciones de cartera y los registros del diario y contador asociados se confirman juntos en SQLite. Un fallo del diario o de una fila del cierre múltiple revierte la operación virtual completa. Los reinicios de sesión y su auditoría también comparten transacción. Binance y SQLite siguen siendo sistemas independientes.

## Validación reproducible

| Comprobación | Resultado |
| --- | --- |
| `services/engine`: `.\.venv\Scripts\python.exe -B test_offline.py` | **138/138**, 14 pruebas nuevas. Persiste el aviso de Starlette sobre `httpx` en `TestClient`. |
| `apps/web`: `npx --no-install tsc --noEmit` | Correcto. |
| `apps/web`: `npm run lint` | 0 errores, 7 avisos previos de `<img>`. |
| `apps/web`: `npm run build` | Correcto con destinos de prueba locales para base, autenticación y motor. |
| Chrome, 1440 / 768 / 390 px | Regresiones de emergencia, boleta, órdenes, sesión y simulación. Se verificaron cambio de contexto durante una cancelación, desconexión y reconexión, y ausencia de desbordamiento horizontal en los paneles comprobados. |

Después del build, desde `apps/web`, con Chrome, Playwright resoluble por Node y la `.venv` del motor preparada:

```powershell
node ../../docs/qa/boleta.cjs
node ../../docs/qa/fase-3.cjs
node ../../docs/qa/fase-4.cjs
node ../../docs/qa/fase-5.cjs
```

`QA_CAPTURES` permite indicar un directorio de salida. La regresión de fase 1 se repitió con el `check.cjs` temporal de las entregas anteriores. El nuevo script de fase 5 monta la terminal React con el CSS compilado. Playwright intercepta la red y pasa las peticiones al proceso Python por entrada y salida estándar. Este ejecuta las rutas FastAPI con transporte ASGI, token de prueba y SQLite temporal. Se comprueba que el motor arranque en simulación antes de iniciar el escenario de navegador. Se inyectan cotizaciones y filtros; las propuestas, cálculos, cierres y diario se generan en el motor.

**Caso reproducido en los tres tamaños:** saldo inicial ficticio de 1000 USDT. Una entrada LONG de 1 SOL a 100, con gatillo en 90 y 10×, reserva 19 USDT y paga 0,05 USDT de entrada. Un doble clic genera una sola solicitud. Se fuerza la caducidad y se recupera la cotización. El cierre preparado a 101 se rechaza con HTTP 409 al cambiar a 102 y deja el historial intacto. Tras renovar la propuesta y cerrar 0,5 SOL, el neto es `1 − 0,025 − 0,0255 = 0,9495 USDT`; quedan 0,5 SOL y 1000,9245 USDT en billetera. Los valores son datos de prueba.

## Archivos

| Área | Rutas |
| --- | --- |
| Motor | `services/engine/`: `display_reads.py`, `api_server.py`, `binance_service.py`, `order_center.py`, `risk_manager.py`, `simulator.py`, `sessions.py`, `journal.py`, `database.py` |
| Web | `apps/web/app/`: `(main)/terminal/page.tsx`, `lib/engineClient.ts`, `hooks/usePanelRead.ts`, `hooks/useMarketQuotes.ts`, `hooks/useSymbolOrders.ts`, `hooks/useEngineStream.tsx` |
| Componentes | `apps/web/components/Sidebar.tsx` y `terminal/`: `MarketWorkspace.tsx`, `OrderCenter.tsx`, `PriceLadderChart.tsx`, `EntryTicket.tsx`, `EntrySummary.tsx`, `LivePositionsPanel.tsx`, `TelemetryHeader.tsx`, `SimulationPanel.tsx`, `SessionPanel.tsx`, `SafetyCenter.tsx` |
| Validación | `services/engine/test_offline.py`, `tests/test_phase4.py`, `tests/test_phase5.py`; `docs/qa/`: `boleta.cjs`, `fase-3.cjs`, `fase-4.cjs`, `fase-5.cjs`, `engine_offline.py` |
| Documentación | [Fase 1](fase-1.md), [fase 2](fase-2.md), [fase 3](fase-3.md), [fase 4](fase-4.md), `fase-5.md` y `capturas-fase-5/` |

## Capturas

- Escritorio: [diagnóstico y cartera virtual](capturas-fase-5/diagnostico-1440.png).
- Tableta: [diagnóstico](capturas-fase-5/diagnostico-768.png) y [rechazo por cambio de precio](capturas-fase-5/precio-cambio-768.png).
- Móvil: [datos caducados](capturas-fase-5/caducidad-390.png) y [reducción verificada](capturas-fase-5/cierre-390.png).

## Alcance pendiente

Se requiere un único proceso de motor por cuenta y base. La prueba integrada sustituye el proxy de Next.js, Neon Auth, el transporte WebSocket y los servicios externos. No ejercita la barra lateral completa ni los trabajadores de producción. Quedan pendientes de validación controlada el acceso del operador, los permisos, cuotas y latencias reales, las lecturas del exchange y la recuperación en el entorno de destino.

El simulador mantiene la entrada inmediata al precio del plan (incluida LIMIT), el último precio como referencia y el cierre al gatillo en lugar de una segunda pata. Tras una recompra, la simulación recalcula el TP 1:1,5 con el nuevo promedio; la estrategia real retira ese TP. Esto puede producir salidas distintas aun con los mismos precios. La comisión virtual fija es del 0,05 % por lado. No se modelan financiación, deslizamiento, liquidación, profundidad, llenados parciales de órdenes ni trailing, descarga o desmonte. La muestra periódica puede omitir cruces entre dos lecturas. Las capturas y resultados de QA no acreditan seguridad para operar capital real.
