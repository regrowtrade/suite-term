# Fase 2 · Boleta, revisión de riesgo y perfiles

> Actualización de la [fase 5](fase-5.md): desde la fase 4, confirmar una simulación abre una posición virtual persistente. En este modo la referencia es el último precio y las opciones de trailing y descarga del perfil permanecen inactivas.

## Cómo preparar una entrada

1. Comprueba **modo, cuenta, antigüedad de los datos y riesgo abierto** en la franja de seguridad. Desde **Emergencia y límites** puedes revisar las acciones pendientes y los límites vigentes. El cambio de modo queda en la cabecera.
2. Elige el símbolo y la dirección de la entrada. El precio límite se inicializa con la primera cotización reciente y se puede editar. En una orden de mercado, el motor vuelve a consultar el precio antes de confirmar.
3. Elige **Por gatillo** para calcular la cantidad o **Por margen** para calcular el gatillo. El riesgo inicial y los parámetros de recompra proceden de la configuración del motor. El margen y el apalancamiento empiezan vacíos. Un perfil puede completar el apalancamiento.
4. Revisa la entrada, las recompras, el precio promedio, la pata de cobertura y el TP inicial. Cuando se muestra el gráfico, los niveles previstos aparecen con trazo discontinuo. La estimación se solicita al motor tras 550 ms sin editar la boleta. Puedes actualizarla con **Recalcular plan**.
5. **Revisar** solicita un nuevo cálculo y una propuesta de un único uso, válida 30 segundos. El diálogo distingue simulación de ejecución real y muestra el riesgo al gatillo. Se exige una aceptación adicional si cambia el saldo o los niveles, si el redondeo supera el objetivo o si se desactiva la cobertura.
6. En simulación, **Confirmar simulación** abre una posición virtual al precio del plan, incluso con entrada límite. En modo real, la acción de envío identifica dirección y destino. El motor revalida parámetros, cantidades, precios, cuenta y límites al ejecutar. Si no hay una respuesta verificable, comprueba el identificador en Binance y el estado del motor antes de decidir cómo proceder. Sigue vigente el [procedimiento de la fase 1](fase-1.md).

## Interpretación de los importes

El objetivo se calcula sobre el saldo USDT de la billetera. El motor usa los precios y las cantidades normalizados a los pasos del contrato para calcular:

- **Riesgo al gatillo:** diferencia absoluta entre el nocional de los niveles y el de la cobertura al gatillo.
- **Nocional bruto:** suma de ambos nocionales en el plan protegido. Sin cobertura solo se reserva la entrada y el riesgo al gatillo queda sin determinar.
- **Margen previsto:** nocional bruto dividido por el apalancamiento solicitado. Es la reserva conservadora que usa el control de entrada. El margen efectivo del exchange puede variar.

Ejemplo ficticio: LONG a 100, gatillo 90, objetivo 10 USDT, distancia 3 %, dos recompras y paso de cantidad 0,1. Los niveles resultan en 0,3 a 100; 0,3 a 97; 0,6 a 94,09. La cantidad total es 1,2 y el nocional de la cobertura es 108 USDT. El riesgo estimado es **7,554 USDT** y el nocional bruto, **223,554 USDT**. A 10×, el margen previsto es 22,3554 USDT. Otro caso de prueba muestra cómo un objetivo de 1,001 USDT puede terminar en 1,01 USDT por el paso de precio.

El cálculo presupone que se completan todos los niveles. La cobertura puede superar temporalmente la posición. No hay una pérdida máxima garantizada: ejecuciones parciales, financiación, comisiones, deslizamiento y liquidación pueden cambiar el resultado. Los límites del motor se aplican independientemente de los avisos de la interfaz.

## Perfiles de operación

- **Guardar perfil** crea una plantilla con nombre. **Actualizar** permite sustituir sus parámetros por los de la boleta y cambiarle el nombre. **Eliminar** pide confirmación. Cada catálogo admite hasta 20 perfiles y nombres únicos de hasta 32 caracteres.
- **Aplicar** conserva el símbolo y la dirección, activa la protección y restaura el tipo de orden, el método de cálculo, el riesgo, el apalancamiento, las recompras, la distancia, la referencia Mark/Last y las opciones de trailing y descarga. Revisa los campos de precio y margen de la boleta antes de continuar.
- El perfil excluye símbolo, dirección, precios, margen, cantidad, modo real, permisos, límites y autorizaciones de ejecución. Solo se pueden guardar configuraciones con protección activa. Aplicar, guardar o eliminar perfiles no envía órdenes, no modifica el Vigilante ni ajusta el apalancamiento en Binance.
- Se usa la tabla `settings` de SQLite, sin migraciones. Hay un catálogo de simulación local y uno por huella de clave real. Una rotación de clave cambia la huella. La vinculación es la del motor, independiente de la cuenta seleccionada en la bitácora de Neon.
- El motor exige la revisión actual del catálogo para escribir. Si otra pestaña lo modifica, vuelve a abrir los perfiles. Un catálogo ilegible queda bloqueado para evitar sobrescribirlo; el resto de la telemetría y Emergencia siguen disponibles.

## Contratos y archivos

| Área | Archivos dentro de `suite-term` |
| --- | --- |
| Distribución y estilos | `apps/web/app/(main)/terminal/page.tsx`, `terminal.css` |
| Boleta y perfiles | `apps/web/components/terminal/ActionWorkspace.tsx`, `EntryTicket.tsx`, `EntrySummary.tsx`, `TicketProfiles.tsx` |
| Cuenta y seguridad | `apps/web/components/terminal/TelemetryHeader.tsx`, `SafetyCenter.tsx`, `LivePositionsPanel.tsx` |
| Proxy y contratos | `apps/web/app/api/engine/[...path]/route.ts`, `apps/web/app/lib/engineClient.ts` |
| Motor | `services/engine/api_server.py`, `entry_profiles.py`, `risk_manager.py` |
| Pruebas | `services/engine/tests/test_entry_profiles.py`, `docs/qa/boleta.cjs` |

`POST /api/entry/estimate` devuelve un borrador sin `plan_id`. `POST /api/entry/preview` añade la propuesta temporal. `PUT /api/entry/profiles` comprueba autenticación, contexto y revisión bajo el bloqueo de escritura. El estado y el WebSocket incluyen el catálogo. El proxy web exige sesión, origen autorizado y operador. Se mantiene el requisito de un único proceso de motor por base y cuenta.

Las respuestas antiguas se descartan al editar la boleta. Cambiar de símbolo, sesión, cuenta o modo descarta el borrador. Una propuesta de mercado invalidada por una variación de precio sigue bloqueada aunque el precio vuelva al valor anterior. Los controles de antigüedad requieren relojes sincronizados: 10 segundos para la cotización y 12 para la telemetría.

## Validación aislada

- Motor: desde `services/engine`, `.\.venv\Scripts\python.exe -B test_offline.py`. Pasaron 110 pruebas con SQLite temporal, credenciales vacías y conexiones externas bloqueadas. Starlette advierte sobre la futura retirada del soporte de `httpx` en `TestClient`.
- Web: desde `apps/web`, `npx --no-install tsc --noEmit`, `npm run lint` y `npm run build`. Se usan destinos de prueba en localhost para Neon y el motor. Hay siete avisos preexistentes por `<img>`.
- Navegador: desde `apps/web`, después del build, `node ../../docs/qa/boleta.cjs`. Requiere Chrome, `esbuild` en `apps/web/node_modules` y Playwright disponible para Node. Se usaron `esbuild` 0.25.12 y Playwright 1.64.1, este último mediante `NODE_PATH` externo. La variable opcional `QA_CAPTURES` indica el directorio de capturas.

La prueba visual monta la cabecera, la terminal y el proveedor de estado de React con CSS compilado. Intercepta HTTP y WebSocket e inyecta datos ficticios. Comprueba cambios de perfiles, bloqueo por límites, caducidad, doble clic, cambios de precio, cuenta, sesión y modo. La etiqueta de modo real en las pruebas corresponde a una respuesta ficticia. La prueba rechaza cualquier envío que no sea de simulación.

Pasaron TypeScript, ESLint sin errores y el build. Chrome confirmó una sola petición de simulación por doble clic en cada tamaño. También se comprobó el descarte de una revisión tardía al editar el gatillo, la aceptación adicional por redondeo y el bloqueo de perfiles modificados desde otra sesión. Se repitieron los escenarios visuales de fase 1 para cierre parcial y global, límites, emergencia y reconexión del gráfico.

| Capturas sin desbordamiento horizontal | Boleta | Detalle |
| --- | --- | --- |
| Escritorio, 1440 px | [Plan de entrada](capturas-fase-2/boleta-1440.png) | [Revisión](capturas-fase-2/revision-1440.png) |
| Tableta, 768 px, tema claro | [Boleta](capturas-fase-2/boleta-768.png) | [Perfiles](capturas-fase-2/perfiles-768.png) |
| Móvil, 390 px | [Boleta](capturas-fase-2/boleta-390.png) | [Revisión](capturas-fase-2/revision-390.png) |

No se validaron sesiones reales de Neon, el exchange, la barra lateral completa ni una cartera simulada con ejecuciones. El gráfico bajo demanda y los controles de cierre permanecen disponibles. El trabajo de mercado, gráfico, órdenes y atajos queda para la fase 3.

Referencias: [Binance USDⓈ-M Futures: órdenes](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/trade) y [definiciones y filtros](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/common-definition).
