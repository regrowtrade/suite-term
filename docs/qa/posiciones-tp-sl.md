# Posiciones y salidas manuales

## Prueba reproducible en simulación

1. Confirma **Simulación** en la cabecera. Abre varias posiciones de distintos pares; deja al menos una LONG y una SHORT sin auto‑protección. Para comprobar conflictos, conserva otra con cobertura y recompras.
2. En **Posiciones**, ordena por PnL, activa «Solo par actual» y vuelve a mostrar todos. Comprueba que al desplazarte el encabezado permanece visible. Amplía el panel y restáuralo. En móvil, revisa los mismos datos en la pestaña Posiciones.
3. Abre **+ TP / SL** en una fila distinta al par del gráfico. Comprueba símbolo, lado, cantidad y modo. Selecciona 50 %, indica una ganancia en USDT y un SL en % de distancia a la entrada. Revisa los precios y la cantidad ajustada al paso del contrato. Cierra el diálogo: las órdenes deben permanecer sin cambios.
4. Repite y confirma. Deben aparecer las dos salidas en la fila y sobre el gráfico del par. El simulador usa la última cotización pública. Un cierre parcial deja la otra salida activa hasta el tamaño restante. Al cerrar toda la posición se cancelan sus órdenes pendientes.
5. Con una posición a favor, arrastra el SL al lado de ganancia, entre entrada y mercado. Revisa y confirma. Comprueba que no se puede alejar el SL del mercado ni ponerlo donde se activaría de inmediato. Prueba **Break Even** y **BE + comisiones** desde un stop inicial en pérdida.
6. Usa **Quitar** sobre una sola salida. Verifica la orden identificada en la revisión y que la otra permanezca activa. Una revisión caduca a los 30 segundos.
7. Abre **Ver TP / SL** en el par con cobertura. Debe mostrar la estrategia y sus niveles. No debe crear una orden de cierre independiente ni cancelar las recompras.

El ROI usa el margen inicial estimado a precio de entrada. Los importes en USDT son brutos; BE + comisiones estima dos comisiones taker, sin financiación ni deslizamiento.

## Revisión pendiente en Binance Testnet

Usar una cuenta de prueba aislada y verificar **TESTNET** antes de confirmar. Comprobar por separado Hedge Mode con una sola pata y modo unilateral con `reduceOnly`. Verificar la cantidad, el lado de cierre, `workingType`, el precio y el identificador en Binance. Los tipos enviados son `STOP_MARKET` y `TAKE_PROFIT_MARKET`.

- Las órdenes son independientes. El motor envía primero el SL y comprueba su aceptación antes de enviar el TP. Si hay un error, consultar las órdenes abiertas en Binance antes de repetir.
- Al reemplazar una salida se verifica la nueva antes de cancelar la anterior. Si falla la cancelación pueden quedar dos órdenes. Revisar sus identificadores y retirar únicamente la sobrante.
- Tras un cierre parcial externo, comprobar el tamaño de la otra salida. En Binance una orden de cantidad fija puede superar el remanente; el editor permite reducirla al tamaño actual al reemplazarla. Tras cerrar la pata, comprobar la limpieza de órdenes propias con el motor activo.
- Verificar que las órdenes externas, las dos patas simultáneas y la gestión automática del símbolo impiden crear salidas independientes.

Las pruebas en `services/engine/tests/test_manual_exits.py` se ejecutan con `python -B test_offline.py` desde `services/engine`. Usan SQLite temporal y bloquean conexiones externas.
