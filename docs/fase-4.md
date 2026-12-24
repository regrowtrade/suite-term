# Fase 4 · Sesión, límites avanzados, simulación completa y diario

> Informe histórico. La [fase 5](fase-5.md) bloquea nueva exposición al alcanzar el límite de pérdida, reserva el margen del plan virtual y exige un precio público vigente para cerrar. Una propuesta de cierre cuyo precio cambió debe renovarse.

## Alcance

La fase 4 añade una cartera simulada persistente en `suite-term`, controles de sesión y límites avanzados aplicados por el motor, y un diario operativo local. Conserva las garantías de las fases 1 a 3: autenticación, contexto de ejecución, bloqueos por símbolo, prevención de duplicados, Binance como referencia de la cuenta real y ninguna escritura a Binance en simulación.

## Sesión operativa

- La sesión es por cuenta y **día UTC**. Al primer uso del día (o de una cuenta nueva) el motor guarda una línea base con el saldo de billetera confirmado: `walletBalance` en real, `balance` de la cartera virtual en simulación. Cambiar de día UTC renueva automáticamente la sesión.
- **PnL de sesión** = saldo actual de billetera − línea base. La **pérdida desde el inicio** = máximo entre 0 y línea base − saldo actual. Incluye comisiones y financiación ya aplicadas en la billetera; no incluye PnL no realizado.
- **Entradas confirmadas:** cada entrada aceptada se cuenta una sola vez por sesión usando su identificador de cliente en la tabla `session_entries`. En simulación se cuenta al abrir la posición; en real, al aceptar la orden.
- **Controles de sesión:** el panel compacto muestra fecha UTC, PnL, pérdida, entradas, límites y estado. El diálogo permite pausar o reanudar nuevas entradas, y **iniciar una nueva sesión** escribiendo `NUEVA SESION`. El reinicio cambia la línea base al saldo actual confirmado y reinicia el contador de entradas; no borra límites, posiciones, órdenes ni el diario. El backend exige esa frase exacta, contexto vigente y autorización de operador.
- Un estado de sesión ilegible bloquea nuevas entradas y se muestra como **Sesión ilegible**; no se sobrescribe automáticamente, pero una nueva sesión explícita con la frase de confirmación lo reemplaza.

## Límites avanzados

Se añadieron tres límites opcionales a los cinco existentes (riesgo por operación, agregado, exposición, apalancamiento y símbolos). Se editan en **Emergencia y límites → Límites de entrada y sesión**:

| Límite | Comportamiento |
| --- | --- |
| `daily_loss` (USDT) | Bloquea nuevas entradas y el rearme de recompras si la pérdida de sesión supera el límite. |
| `daily_trades` | Bloquea nuevas entradas al alcanzar el número de entradas confirmadas de la sesión. No bloquea recompras de un plan ya abierto. |
| `balance_reserve` (USDT) | Exige que, tras reservar el margen del plan completo (`cost / leverage`, con cobertura conservadora), quede al menos esa reserva en el saldo disponible. Bloquea nuevas entradas. |

Los límites se aplican en `risk.authorize` y, para la pérdida máxima, en `risk.check_grid`; la interfaz muestra el motivo antes de revisar o enviar, pero el backend es la autoridad. Las reducciones y cierres **no** se bloquean. En real, si los límites de sesión están activos y la lectura fresca de cuenta o saldo no está confirmada, la entrada se rechaza; no se asume un saldo cero. El restablecimiento manual de sesión permitido por el operador puede reiniciar la línea base y el contador dentro del mismo día; queda registrado en el diario.

## Simulación completa

La cartera simulada se guarda en SQLite (`settings`, clave `sim:state`) y es independiente de Binance y de la cartera real:

- Al confirmar una entrada simulada se abre una posición virtual al precio del plan, con el apalancamiento y las comisiones simuladas. Si Auto-proteger está activo se crean además órdenes virtuales de recompra límite, una cobertura condicional y el TP inicial 1:1,5 cuando el plan lo permite.
- Una tarea de fondo del motor consulta cotizaciones públicas aproximadamente cada 3 s cuando hay posiciones simuladas. Con cada precio:
  - las recompras límite se llenan al cruzar su nivel y actualizan cantidad, promedio, comisiones y TP;
  - el TP se llena a su precio límite;
  - la cobertura se ejecuta al gatillo o a un precio peor si el mercado abrió con salto, y cierra la posición simulada (no abre una pata contraria de cobertura);
  - se registran operaciones cerradas y el diario.
- El cierre manual o parcial se hace desde **Posiciones simuladas → Reducir**. El flujo abre el mismo diálogo de Emergencia, pero en simulación usa una propuesta local con expiración de 30 s: muestra cantidad, precio marcado, PnL y comisión estimados, y exige confirmación. Al ejecutar se verifica que la posición y cantidad sigan siendo las de la propuesta; si cambiaron, se rechaza y hay que preparar otra.
- **Reiniciar cartera** exige escribir `REINICIAR SIMULACION`. Borra posiciones, órdenes y operaciones virtuales, restaura el saldo inicial (`DRY_RUN_BALANCE`), inicia una sesión simulada nueva y queda en el diario. No toca Binance.
- La comisión simulada es fija: **0,05 % por lado**. No se modelan financiación, deslizamiento, liquidación, ejecuciones parciales ni libro de órdenes. La entrada simulada se llena de inmediato al precio del plan; no espera a que el mercado alcance un límite de entrada. Si no hay cotización pública disponible, se conserva el último precio marcado y no se inventa un cero. Un estado de simulación corrupto deja la instantánea sin confirmar y bloquea las entradas hasta un reinicio explícito.
- En simulación las pestañas Proteger, Desmonte y Auto-TP quedan deshabilitadas: la protección se crea con la entrada y las salidas se gestionan con los controles simulados. El seguimiento de trailing, descarga en break-even y desmonte no está simulado en esta fase.

## Diario de operaciones

El diario es local, por cuenta y modo, en la tabla `journal_entries` (máximo 500 registros por cuenta; la instantánea incluye los 30 más recientes):

- El simulador registra directamente entradas, recompras, coberturas, TP, cierres manuales y reinicios.
- En real, un listener del EventBus guarda eventos de `ENTRY`, `PROTECTION`, `HEDGE`, `TP`, `SAFETY`, `RISK` y `SESSION`. Los eventos `SIMULATION` no se duplican.
- El panel **Diario de operaciones** muestra los últimos ocho registros y permite expandirlos. No envía datos a Neon ni sustituye la sincronización existente del diario real; las operaciones simuladas no se sincronizan a la bitácora real.

## Contratos y persistencia

- Nuevas tablas SQLite `session_entries` y `journal_entries`, creadas con `CREATE TABLE IF NOT EXISTS` en `init_db` (sin migraciones externas).
- Nuevos endpoints, todos con autorización de operador y contexto de ejecución:
  - `POST /api/session/reset` con `{confirmation: "NUEVA SESION"}`.
  - `POST /api/simulation/reset` con `{confirmation: "REINICIAR SIMULACION"}`.
  - `POST /api/simulation/close/preview` con un objetivo `LEG`, `SYMBOL` o `ACCOUNT`; devuelve propuesta de un solo uso de 30 s.
  - `POST /api/simulation/close/execute` con `{plan_id}`.
- `GET /api/state` añade `session`, `simulation` y `journal` (y `simulation: null` en real). El proxy web autoriza las cuatro rutas `POST` nuevas.
- Las propuestas de cierre simulado y los tickets de entrada se invalidan al cambiar contexto, cuenta, modo o tras un reinicio de sesión; el motor sigue exigiendo `X-Execution-Context`.

## Archivos

| Área | Archivos dentro de `suite-term` |
| --- | --- |
| Motor de sesión y diario | `services/engine/sessions.py`, `journal.py`, `database.py` |
| Simulación | `services/engine/simulator.py` |
| Riesgo y API | `services/engine/risk_manager.py`, `api_server.py` |
| Terminal web | `apps/web/app/(main)/terminal/page.tsx`, `terminal.css` |
| Componentes nuevos | `apps/web/components/terminal/SessionPanel.tsx`, `SimulationPanel.tsx`, `JournalPanel.tsx` |
| Componentes ajustados | `EntryTicket.tsx`, `EntrySummary.tsx`, `ActionWorkspace.tsx`, `LivePositionsPanel.tsx`, `SafetyCenter.tsx`, `PriceLadderChart.tsx`, `OrderCenter.tsx` |
| Contratos y proxy | `apps/web/app/lib/engineClient.ts`, `apps/web/app/api/engine/[...path]/route.ts` |
| Pruebas | `services/engine/tests/test_phase4.py`, `docs/qa/fase-4.cjs` |

## Validación aislada

- Motor: desde `services/engine`, `.\.venv\Scripts\python.exe -B test_offline.py`: **124/124** pruebas. Las diez nuevas cubren apertura simulada y persistencia, recompras/TP/cobertura por tick, pérdida máxima bloqueando entradas y rearmes, validación de límites, reinicio de sesión y línea base, reserva mínima, cierre parcial/ejecución única, reinicio y estado corrupto, filtrado del diario, autenticación/contexto de las rutas nuevas, y bloqueo de pérdida máxima en modo real con lectura fresca. Starlette mantiene el aviso de futura retirada de `httpx` en `TestClient`.
- Web: desde `apps/web`, `npx --no-install tsc --noEmit`, `npm run lint` y `npm run build` con destinos de prueba locales. TypeScript correcto, ESLint **0 errores** y los 7 avisos preexistentes por `<img>`; build correcto.
- Navegador: `docs/qa/fase-4.cjs` monta la terminal con el CSS compilado, intercepta HTTP y WebSocket y usa datos ficticios. Pasó en Chrome a **1440, 768 y 390 px**. Comprobó el panel de sesión y sus controles, pausa/reanudación y reinicio de sesión con frase, los ocho límites y su envío, entrada simulada desde la boleta, creación de posición y órdenes virtuales, cierre simulado parcial con verificación, reinicio de cartera con frase, diario local, ausencia de desbordamiento horizontal y comportamiento con barra lateral de 16rem.
- Regresiones: `docs/qa/boleta.cjs` (fase 2), `docs/qa/fase-3.cjs` (fase 3) y la regresión de fase 1 pasaron a los tres tamaños. La regresión de fase 1 se ejecutó con el contador de campos de límites actualizado de 5 a 8 (los tres límites avanzados nuevos).

No se validaron Binance real, Neon, latencias de producción ni la tarea de fondo de simulación contra el mercado real. Todas las pruebas usaron SQLite temporal, red interceptada o dobles de prueba; no se enviaron órdenes reales, no se cancelaron órdenes reales y no se modificó ninguna configuración de Binance.

## Capturas

| Vista | Captura |
| --- | --- |
| Escritorio, 1440 px | [Terminal con simulador, sesión y diario](capturas-fase-4/inicio-1440.png) · [Entrada simulada](capturas-fase-4/entrada-simulada-1440.png) |
| Escritorio, diálogos | [Cierre simulado](capturas-fase-4/cierre-simulado-1440.png) · [Límites avanzados](capturas-fase-4/limites-1440.png) |
| Tableta, 768 px | [Controles de sesión](capturas-fase-4/sesion-768.png) |
| Móvil, 390 px | [Terminal](capturas-fase-4/inicio-390.png) · [Sesión](capturas-fase-4/sesion-390.png) · [Cartera reiniciada](capturas-fase-4/reiniciada-390.png) |

Las capturas usan respuestas ficticias y la etiqueta `Simulación`; no representan una cuenta real de Binance.

## Limitaciones y pendientes

- El simulador es deliberadamente conservador en alcance, no un replicador exacto del exchange: comisión fija, sin financiación, deslizamiento, liquidación, parciales, libro de órdenes ni pata contraria de cobertura. El precio de entrada se llena al confirmar; las recompras, TP y cobertura reaccionan a cotizaciones públicas cada ~3 s. La ejecución manual usa el precio de la propuesta mientras la posición y cantidad no cambien.
- La pérdida de sesión en real usa `walletBalance` y no incluye PnL no realizado. El reinicio manual de sesión queda permitido por el operador y registrado; no es una barrera contra el propio operador. Los límites se evalúan al autorizar entradas, no de forma continua sobre posiciones ya abiertas.
- El diario es local y no se sincroniza con Neon; la bitácora real existente sigue su flujo independiente. Un estado local corrupto bloquea entradas o simulación según corresponda, pero no se autorrepara sin confirmación explícita.
- La fase 4 no incluye ejecución de trailing/descarga/desmonte dentro del simulador, ni diario sincronizado de simulación con la bitácora. Queda pendiente la fase 5: optimización, endurecimiento y validación integral con el entorno real bajo control del operador.
