# Pérdida sobre equity: contrato y límites

`limits.equity_loss` es un importe positivo en USDT, opcional e independiente
de `daily_loss` (wallet). El PUT conserva `equity_loss` si se omite y lo
desactiva con `null`. Al activarlo después de estar desactivado se descarta la
línea base anterior.

En simulación, con límite activado, `POST /api/safety/equity-baseline` acepta
`{"confirmation":"INICIAR EQUITY"}` bajo la autenticación y contexto habituales.
Crea una línea base **en ese instante**, o la reemplaza con esa confirmación
explícita; invalida propuestas pendientes. Exige equity positivo y cotizaciones
de mercado recientes para todas las posiciones. No utiliza precios de entrada
como cotización ni crea baselines retroactivas. Un reset de simulación cambia
la identidad de la cartera y deja la línea base anterior sin efecto.

`safety.equity_loss` expone `status` (`disabled`, `incomplete`, `verified`),
`baseline_equity`, `current_equity`, `loss`, `started_at` y `reason`. En
simulación, `verified` significa únicamente que la cartera virtual local y
sus cotizaciones satisfacen las comprobaciones de este motor, no que estén
verificados contra un exchange. La pérdida es
`max(0, baseline - (wallet + PnL no realizado))`, con cálculo decimal y
sin usar los floats de presentación. El umbral se alcanza con `loss >= límite`.
Las comisiones y PnL realizados ya están en el saldo virtual.

Sin baseline, con datos ilegibles, precios no recientes, o tras reset, el estado
es `incomplete` y se bloquean entradas y rearme. También se impiden nuevos
llenados de recompras virtuales pendientes; SL, TP y cierres siguen funcionando.
El simulador no implementa depósitos ni retiros; su reset invalida la baseline.
No se detectan manipulaciones externas de SQLite ni se garantiza integridad
frente a otro proceso que modifique el estado directamente.

En real, cuando `limits.equity_loss` está configurado y Binance está
conectado, `POST /api/safety/equity-baseline` con `{"confirmation":"INICIAR EQUITY"}`
consulta `GET /fapi/v2/account` (`marginBalance` exacto en modo single-asset
USDT) y el historial reciente de `GET /fapi/v1/income` (sin el parámetro
deprecado `page`), fija la línea base en ese instante y guarda los `tranId` ya
presentes para no contabilizarlos dos veces. No crea baselines retroactivas ni
infiere transferencias.

Para evaluar la pérdida real (`verify_live_equity`), el motor descuenta del
cambio de `marginBalance` únicamente los flujos externos verificables
`TRANSFER` en `USDT` (`adjusted_baseline = baseline + net_external_flow`,
`loss = max(0, adjusted_baseline - current_equity)`). Los eventos de trading
(`REALIZED_PNL`, `COMMISSION`, `FUNDING_FEE`) ya están reflejados en
`marginBalance` y no se duplican. Ante modo `multiAssetsMargin=true`, activos
distintos de `USDT`, tipos de ingreso no clasificables (`WELCOME_BONUS`,
`INSURANCE_CLEAR`, etc.), retiros que igualen o superen la línea base,
truncamiento de paginación o cualquier fallo de lectura, el estado pasa de
forma conservadora (`fail-closed`) a `incomplete` y bloquea entradas y rearmes.

Limitaciones reales: `GET /fapi/v1/income` puede tener retraso de propagación
en Binance; las lecturas de cuenta e historial son secuenciales y no atómicas;
no se cancelan órdenes ya enviadas al exchange (pueden ejecutarse y requieren
gestión explícita del operador). La política no liquida posiciones, no protege
contra pérdidas en tiempo real como una orden stop y no debe considerarse una
garantía de pérdida máxima.
