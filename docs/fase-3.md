# Fase 3 · Mercado, gráfico, órdenes y atajos

> Informe histórico. La [fase 5](fase-5.md) agrupa las consultas de precios y órdenes, añade el contexto a las lecturas reales de órdenes y pausa las consultas de pantalla en pestañas ocultas.

## Qué se añadió

La terminal mantiene las protecciones de las fases anteriores y añade cuatro frentes de trabajo:

- **Mercado:** el catálogo de contratos USDT de Binance alimenta la búsqueda por símbolo con sugerencias. Cada botón de acceso rápido muestra último precio y antigüedad; los símbolos sin cotización fiable aparecen como **— / sin verificar**, nunca como cero. La entrada sigue bloqueada si el último precio seleccionado no está confirmado.
- **Gráfico:** cada nivel indica su origen. Las órdenes abiertas y posiciones confirmadas en Binance se dibujan con **línea continua** y el prefijo `Binance ·`; los planes, promedios, break-even y datos sin verificar usan **línea discontinua** y el prefijo `Plan ·` o `Sin verificar ·`. La leyenda se muestra bajo el gráfico y en la tira de niveles cuando el gráfico está oculto.
- **Órdenes:** el panel **Órdenes y actividad** consulta Binance para el símbolo seleccionado y muestra órdenes abiertas, ejecuciones parciales con su progreso, el SL/cobertura condicional, el historial reciente y el registro de entradas del motor (incluidos rechazos y revisiones pendientes). Cada fila distingue **Propia · (rol)** de **Externa · no gestionada**.
- **Atajos:** `/` enfoca el buscador, `G` muestra u oculta el gráfico, `E/P/D/T` cambian a Entrada, Proteger, Desmonte y Auto-TP, y `?` abre la ayuda. Solo navegan y preparan la vista: no envían órdenes, no confirman diálogos, no cambian el modo y se ignoran al escribir, con modificadores o mientras hay un diálogo abierto.

## Cómo opera la cancelación

El centro de órdenes es de **solo lectura**. No se añadió un endpoint genérico de cancelación que pudiera retirar una orden suelta sin conocer el estado del monitor correspondiente. Las acciones disponibles delegan en los flujos ya verificados del motor:

| Orden propia | Acción en el panel | Qué hace |
| --- | --- | --- |
| Auto-TP (`tp`) | Cancelar Auto-TP | Confirma y llama a `DELETE /api/tp/{symbol}`; el motor cancela la orden registrada y verifica el resultado. |
| Recompra o cobertura (`rebuy`, `coverage`) | Cancelar protección | Pide confirmación y usa `DELETE /api/protection/{symbol}`. El motor rechaza si hay exposición abierta o una entrada pendiente y conserva las órdenes externas. |
| Grilla, TP o SL del desmonte (`grid`, `hedge_tp`, `hedge_sl`) | Abortar desmonte | Pide confirmación y usa `DELETE /api/hedge/{symbol}`. No cierra posiciones y el motor rechaza si el stop sigue activo con exposición. |
| Entrada propia pendiente o parcial (`entry`) | Revisar cancelación | Abre **Emergencia** con el alcance de cancelación de entradas; el operador prepara y verifica la propuesta en Binance antes de confirmar. El preview muestra todas las entradas propias afectadas. |
| Cualquier orden externa | Sin acción | Se conserva y solo puede gestionarse directamente en Binance. |

Las cancelaciones mantienen contexto de ejecución, autorización de operador, confirmación y doble clic bloqueado. Un fallo de lectura, una respuesta parcial o una lista obsoleta **no** habilitan botones de cancelación: se muestran como «Última lectura sin verificar» y el motor conserva la última palabra al ejecutar. Tras una cancelación confirmada se refrescan tanto la instantánea como la lista de órdenes.

## Datos y contratos nuevos

- `GET /api/market/quotes?symbols=BTCUSDT,ETHUSDT`: hasta 16 símbolos USDT por petición. Devuelve `quotes`, `missing` y `as_of`. Una cotización caducada, inválida o ausente se incluye en `missing`; un fallo de Binance responde `503` y la interfaz deja de mostrar esas cotizaciones como verificadas.
- `GET /api/orders/{symbol}`: devuelve `symbol`, `dry_run`, `as_of`, `open_orders`, `open_algos`, `history` (máx. 12, sin repetir órdenes abiertas) y `entries`. Lee `openOrders`, `openAlgoOrders`, `allOrders` (límite 20) y `allAlgoOrders` (límite 20) de Binance. Cualquier forma inesperada o error se convierte en `503`; nunca en una lista vacía. En simulación devuelve listas vacías sin consultar Binance.
- La clasificación propia/externa usa protecciones, recompras, coberturas, grillas, TP/SL de desmonte, Auto-TP, entradas registradas e intenciones pendientes guardadas por el motor. Las entradas recientes incluyen el estado local (`REVIEW`, `REJECTED`, etc.) además del estado de la orden de Binance.
- El proxy web autoriza únicamente las nuevas rutas `GET` de operador; no se añadió ninguna escritura nueva.
- La vigencia de la lectura de órdenes es de **12 s**; la de cada cotización, **10 s**. La hora del servidor y del navegador debe estar sincronizada, igual que en las fases anteriores.

Referencias oficiales consultadas: [órdenes abiertas](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Current-All-Open-Orders), [todas las órdenes](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/All-Orders), [órdenes condicionales abiertas](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Current-All-Algo-Open-Orders), [historial de órdenes condicionales](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Query-All-Algo-Orders), [cancelar orden](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Cancel-Order) y [cancelar orden condicional](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Cancel-Algo-Order).

## Archivos

| Área | Archivos dentro de `suite-term` |
| --- | --- |
| Terminal y estilos | `apps/web/app/(main)/terminal/page.tsx`, `terminal.css` |
| Mercado y órdenes | `apps/web/components/terminal/MarketWorkspace.tsx`, `OrderCenter.tsx` |
| Gráfico y atajos | `apps/web/components/terminal/PriceLadderChart.tsx`, `ActionWorkspace.tsx`, `ShortcutHelp.tsx`, `shortcuts.ts` |
| Hooks de datos | `apps/web/app/hooks/useMarketQuotes.ts`, `useSymbolOrders.ts` |
| Contratos y proxy | `apps/web/app/lib/engineClient.ts`, `apps/web/app/api/engine/[...path]/route.ts` |
| Motor | `services/engine/order_center.py`, `binance_service.py`, `api_server.py`, `database.py` |
| Pruebas | `services/engine/tests/test_order_center.py`, `docs/qa/fase-3.cjs`, `docs/qa/boleta.cjs` |

## Validación aislada

- Motor: desde `services/engine`, `.\.venv\Scripts\python.exe -B test_offline.py`. Pasaron **114/114** pruebas con SQLite temporal, credenciales vacías y conexiones externas bloqueadas. Las cuatro nuevas cubren clasificación propia/externa y parciales, lecturas fallidas o incoherentes, autenticación y límites de cotizaciones, y cotizaciones caducadas/ausentes sin convertirlas en cero. Starlette mantiene el aviso de futura retirada de `httpx` en `TestClient`.
- Web: desde `apps/web`, `npx --no-install tsc --noEmit`, `npm run lint` y `npm run build` con destinos de prueba locales. TypeScript correcto, ESLint **0 errores** y 7 avisos preexistentes por `<img>`; build de Next.js correcto.
- Navegador: `docs/qa/fase-3.cjs` monta la terminal con CSS compilado, intercepta HTTP y WebSocket e inyecta datos ficticios. Pasó en Chrome a **1440, 768 y 390 px**. Comprobó sugerencias y selección de ETH, cotización marcada como `sin verificar`, filas propias/externas, ejecución parcial, rechazo, preview de cancelación de entrada con órdenes externas conservadas, fallo de lectura con acciones deshabilitadas, doble clic con una sola cancelación de Auto-TP, gráfico con niveles confirmados frente a planificados, ayuda y pestañas por teclado sin saltarse el diálogo de confirmación, tema claro y disponibilidad con barra lateral de 16rem.
- Regresiones: se repitieron las pruebas visuales de fase 2 (`docs/qa/boleta.cjs`) y de fase 1 (`check.cjs`) a los tres tamaños, incluidos los escenarios de cierre, emergencia, límites y reconexión del gráfico.

No se validaron sesiones reales de Neon, credenciales de Binance, latencias de producción, la barra lateral completa en navegador ni una cartera simulada con ejecuciones reales. Las pruebas no enviaron órdenes, no cancelaron órdenes reales y no modificaron configuraciones de Binance. La etiqueta `REAL / QA-local` de las capturas procede de respuestas ficticias interceptadas.

## Capturas

| Vista | Captura |
| --- | --- |
| Escritorio, 1440 px | [Órdenes y actividad](capturas-fase-3/ordenes-1440.png) · [Gráfico con niveles diferenciados](capturas-fase-3/grafico-1440.png) |
| Tableta, 768 px | [Cancelación de entrada con preview](capturas-fase-3/cancelar-entrada-768.png) · [Tema claro](capturas-fase-3/claro-768.png) |
| Móvil, 390 px | [Órdenes](capturas-fase-3/ordenes-390.png) · [Atajos](capturas-fase-3/atajos-390.png) · [Confirmación de Auto-TP](capturas-fase-3/confirmar-tp-390.png) |

## Limitaciones y pendientes

- El panel de órdenes consulta Binance cada 6 s y las cotizaciones cada 4 s por pestaña abierta. El filtro de lectura del motor es local; varias pestañas o un uso muy intensivo pueden acercarse a los límites de peso de Binance. La optimización de estas lecturas queda para la fase 5.
- La clasificación de una orden como propia depende de los registros actuales del motor. Si se pierde el seguimiento local, la orden se muestra como externa y no se ofrece cancelarla desde aquí; es la opción conservadora. Un historial de ciclos anteriores puede aparecer como externo cuando la protección se reutilizó para otro ciclo.
- La cancelación de protección o de desmonte actúa sobre el flujo completo del símbolo, no sobre una orden suelta aislada; la confirmación lo indica. La cancelación de entradas desde Emergencia muestra y afecta a todas las entradas propias incluidas en su preview, aunque el botón se haya abierto desde una fila concreta.
- La lista de órdenes del gráfico solo muestra niveles con precio o gatillo positivo y confirmados por la lectura de órdenes. Las posiciones siguen dependiendo de la telemetría; si esta caduca, se dibujan como «Sin verificar».
- Los atajos no incluyen teclas para confirmar, enviar, cerrar posiciones ni cambiar de modo de ejecución. La ayuda y el bloqueo por diálogo son intencionales.
- Siguen pendientes las fases 4 y 5: sesión, límites avanzados, simulación completa, diario de operaciones, optimización y validación integral.
