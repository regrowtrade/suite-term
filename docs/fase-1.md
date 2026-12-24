# Fase 1 · Control de exposición en `/terminal`

> Informe histórico. La [fase 4](fase-4.md) incorporó una cartera virtual persistente y la [fase 5](fase-5.md) actualizó sus controles de precios, margen y cierre.

## Alcance y operación

- Las posiciones y órdenes se comprueban en Binance Futures. El motor conserva en SQLite las intenciones, la configuración y el historial de cierres. La simulación de la terminal calcula planes con saldo ficticio. El simulador de ejecuciones es exclusivo de las pruebas.
- La cuenta se identifica por una huella abreviada de la clave configurada. Una rotación de clave requiere revisar la vinculación de la base antes de volver a operar. La huella no es el UID de Binance.
- Las propuestas duran 30 segundos, quedan vinculadas a sesión, modo y parámetros y se invalidan al reiniciar. Los precios de entrada se consideran obsoletos a los 10 segundos; la telemetría de cuenta a los 12. La hora del servidor y del navegador debe estar sincronizada.
- **Pausar entradas** conserva las órdenes existentes y las protecciones. **Pausar automatizaciones** suspende Vigilante, trailing, descarga y rearme. Siguen funcionando el seguimiento de protección, Auto-TP y los desmontes iniciados, salvo los símbolos bloqueados por revisión.
- La reducción permite cantidad exacta o 25/50/75/100 % de cada pata. Los porcentajes parciales se redondean hacia abajo al paso permitido. Una cantidad explícita inválida, un contrato sin filtros o un tamaño superior al máximo de mercado requieren revisión. El motor no divide automáticamente una orden grande.
- Hedge Mode usa la pata explícita; One-way usa `BOTH` y `reduceOnly` en cierres. El motor no cambia el modo de posición. La estrategia de apertura con cobertura requiere Hedge Mode.
- El cierre de cuenta exige escribir `CERRAR` seguido de la cuenta mostrada. Incluye posiciones, entradas pendientes identificadas como propias y recompras registradas, incluso sin posición. Pausa entradas y conserva órdenes externas. Las entradas sin confirmar mantienen el resultado en revisión porque podrían ejecutarse después del cierre.
- El coste estimado usa la comisión taker y hasta 20 niveles del libro. El deslizamiento se mide frente a la mejor oferta del lado correspondiente. La profundidad puede cambiar entre la consulta y la ejecución. Si falta una lectura fiable, el coste queda sin estimación.

## Ante un resultado incierto

1. Consultar el historial de Emergencia, el identificador de cada orden y las posiciones en Binance. No repetir una orden con estado desconocido.
2. **Reconciliar** consulta órdenes y posiciones sin reenviar el cierre. Si el símbolo quedó sin posición, puede retirar las órdenes propias incluidas en el plan. Las intenciones interrumpidas se revisan al iniciar el motor.
3. Un cierre parcial puede dejar una cobertura mayor que la posición, un TP o una grilla incompatible. Se detiene la automatización del símbolo. Las órdenes ya aceptadas por Binance siguen activas hasta que se ejecuten o cancelen. Verificar y ajustar manualmente en Binance: retirar un stop antes de sustituirlo puede dejar exposición sin cobertura, y duplicarlo puede abrir una posición contraria.
4. Para reconocer una cobertura ajustada debe quedar una única orden compatible con dirección, cantidad, gatillo y referencia originales, sin grilla ni TP pendiente. Debe constar la cancelación del stop sustituido sin ejecución. La reconciliación adopta esa orden para su gestión posterior y deja desactivados trailing y recompras. Si persiste una discrepancia, el símbolo requiere supervisión.

`VERIFIED` confirma el resultado esperado. `PARTIAL` y `REVIEW` mantienen bloqueos; `SKIPPED` indica que no se inició el envío. `RECONCILED` indica que las lecturas permiten cerrar la revisión con diferencias respecto de lo solicitado.

## Límites y restricciones

Los límites son opcionales y se guardan por cuenta y modo. El riesgo al gatillo usa el coste de los niveles normalizados y la cantidad total. El nocional bruto del plan protegido incluye la pata contraria al gatillo; el margen de entrada se estima de forma conservadora con ambas patas. La exposición bruta abierta suma nocionales absolutos y la neta resta los cortos. El riesgo de planes gestionados excluye comisiones, funding, liquidación y deslizamiento. El límite agregado bloquea entradas si el riesgo existente no puede verificarse. Los cierres mantienen su propia validación independiente.

Se requiere **un único proceso de motor** por base y cuenta. Los bloqueos de órdenes y el registro de propuestas en memoria no coordinan varios procesos. El cierre de varios símbolos se realiza secuencialmente. El motor admite contratos USDT con filtros disponibles. Un contrato incompatible puede impedir preparar el cierre global; gestionar por símbolo y comprobar el resto en Binance. Si se agota el tiempo del proxy, comprobar el historial antes de cualquier nueva acción. No existe una transacción atómica entre Binance y SQLite.

El panel calcula el riesgo de los planes gestionados usando las órdenes consultadas para los símbolos en seguimiento. Puede haber órdenes externas en otros símbolos. Antes de autorizar una entrada real, el motor vuelve a consultar las posiciones y órdenes de toda la cuenta. Una lectura de riesgo sin confirmar impide autorizar entradas con límite agregado.

## Archivos

- `services/engine/`: `api_server.py`, `binance_service.py`, `database.py`, `strategy.py`, `risk_manager.py`, `position_closer.py`, `protection.py`, `auto_tp.py`, `hedge_manager.py`, `exit_monitor.py`.
- `services/engine/`: `test_offline.py`, `tests/test_safety.py`, `tests/test_entry_and_api.py`, `tests/test_exit_monitor.py`, `tests/test_hedge_immediate_sl.py`.
- `apps/web/app/`: `(main)/MainShell.tsx`, `(main)/settings/page.tsx`, `(main)/terminal/page.tsx`, `api/engine/[...path]/route.ts`, `hooks/useEngineStream.tsx`, `lib/engineClient.ts`.
- `apps/web/components/`: `terminal/SafetyCenter.tsx`, `terminal/LivePositionsPanel.tsx`, `terminal/ActionWorkspace.tsx`, `terminal/TelemetryHeader.tsx`, `terminal/PriceLadderChart.tsx`, `ui/CommandPalette.tsx`.

## Validación aislada

Desde `services/engine`: `.\.venv\Scripts\python.exe -B test_offline.py`. El ejecutor deshabilita `.env`, credenciales, escrituras reales y conexiones externas, y usa SQLite temporal. Desde `apps/web`: `npx tsc --noEmit`, `npm run lint`, `npm run build`.

Pasaron las 100 pruebas del motor. Cubren, entre otros casos, doble confirmación, cambios de cuenta y modo, reinicios, ejecuciones parciales, pérdida de telemetría, protección residual, TP y desmonte. En el desmonte se comprobó que una interrupción tras recibir el acuse del stop permite recuperar el identificador sin reenviar la orden y que un fallo de persistencia conserva la intención. La regresión de dimensionamiento LONG con entrada 100, gatillo 90, riesgo de 10 USDT, dos recompras y paso 0,1 produce cantidades 0,3 / 0,3 / 0,6 y total 1,2.

TypeScript y la compilación de Next.js finalizaron correctamente. ESLint informó de siete avisos preexistentes por el uso de `<img>`. Starlette avisó de la futura retirada del soporte de `httpx` en su cliente de pruebas.

Las capturas usan datos ficticios e interceptación de red en Chrome. La etiqueta «REAL / QA-local» permite evaluar la interfaz de confirmación sin acceso al exchange. No cubren autenticación real, conectividad con Binance, latencias de producción ni una sesión de negociación.

Se probaron los componentes React con el CSS compilado a 390, 768 y 1440 px, sin desbordamiento horizontal. Se comprobó que un doble clic genera una sola solicitud por cierre, que una cuenta incorrecta mantiene bloqueada la confirmación global y que el gráfico puede recuperar el flujo de precios mientras la telemetría de cuenta sigue caducada.

- Escritorio: [terminal](capturas-fase-1/terminal-1440.png), [emergencia](capturas-fase-1/emergencia-1440.png), [telemetría caducada](capturas-fase-1/desconexion-1440.png).
- Tableta: [cierre del 50 %](capturas-fase-1/parcial-768.png).
- Móvil: [límites](capturas-fase-1/limites-390.png), [confirmación global](capturas-fase-1/global-390.png).

Referencias oficiales: [órdenes y modo de posición](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/trade), [filtros](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/common-definition), [cambios de WebSocket](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/websocket-market-streams/Important-WebSocket-Change-Notice).
