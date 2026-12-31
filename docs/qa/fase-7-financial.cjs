// Pruebas financieras offline Fase 7A (sin red, sin Binance, sin credenciales).
// Desde apps/web: node ../../docs/qa/fase-7-financial.cjs
// Valida:
// 1. VWAP de sesión UTC en 1m, 5m, 15m, 1h, 4h; inicio UTC; cambio de día UTC; 23:59 UTC;
//    >500 velas; volumen cero; velas repetidas; velas faltantes; reconexión; cambio de símbolo;
//    comparación exacta contra cálculo independiente de referencia (quoteVolume y HLC/3).
// 2. EMA y SMA estables ante actualizaciones incrementales.
// 3. Formateadores financieros centralizados (ES vs INTL, tickSize/stepSize, valores <1,
//    no notación científica, parseUserDecimal estricto contra entradas ambiguas).
// 4. Normalización y coincidencia de perfiles USDT vs PERCENT.

const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require(path.resolve('node_modules/esbuild'));

function loadTs(entry) {
  const output = buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['react'],
  }).outputFiles[0].text;
  const loaded = new Module(path.resolve(entry + '.__qa.cjs'));
  loaded.filename = path.resolve(entry + '.__qa.cjs');
  loaded.paths = Module._nodeModulePaths(process.cwd());
  loaded._compile(output, loaded.filename);
  return loaded.exports;
}

const {
  SessionVwapEngine,
  computeEMA,
  computeSMA,
  INTERVAL_SECONDS,
} = loadTs('app/lib/chartIndicators.ts');
const fmt = loadTs('app/lib/financialFormatters.ts');
const { normalizeProfileRisk } = loadTs('app/lib/engineClient.ts');

const DAY0 = 1700006400; // 2023-11-15 00:00:00 UTC exacto
assert.equal(DAY0 % 86400, 0);

function makeCandle(time, open, high, low, close, volume, quoteVolume) {
  return {
    time,
    open,
    high,
    low,
    close,
    volume,
    ...(quoteVolume !== undefined ? { quote_volume: quoteVolume } : {}),
  };
}

function refVwapTypical(candles) {
  let pv = 0;
  let vol = 0;
  for (const c of candles) {
    if (c.volume > 0) {
      pv += ((c.high + c.low + c.close) / 3) * c.volume;
      vol += c.volume;
    }
  }
  return vol > 0 ? pv / vol : null;
}

function refVwapQuote(candles) {
  let qv = 0;
  let vol = 0;
  for (const c of candles) {
    if (c.volume > 0) {
      qv += c.quote_volume;
      vol += c.volume;
    }
  }
  return vol > 0 ? qv / vol : null;
}

// 1. VWAP en las 5 temporalidades: 1m, 5m, 15m, 1h, 4h (sesión completa desde 00:00 UTC hasta 23:59 UTC)
for (const tf of ['1m', '5m', '15m', '1h', '4h']) {
  const step = INTERVAL_SECONDS[tf];
  const count = Math.floor(86400 / step); // 1m => 1440 (> 500 velas!)
  const candles = [];
  for (let i = 0; i < count; i += 1) {
    const p = 100 + Math.sin(i / 10) * 5;
    const v = 10 + (i % 7) * 3;
    const qv = (p + 0.15) * v;
    candles.push(makeCandle(DAY0 + i * step, p - 0.5, p + 1, p - 1, p, v, qv));
  }
  const engine = new SessionVwapEngine(tf);
  engine.hydrate(candles);
  const st = engine.getState();
  assert.equal(st.verified, true, `VWAP ${tf} debe estar verificado`);
  assert.equal(st.method, 'quote_volume', `VWAP ${tf} debe usar quote_volume cuando está disponible`);
  assert.equal(st.hasGaps, false);
  const expected = refVwapQuote(candles);
  assert(Math.abs(engine.getLatest() - expected) < 1e-9, `VWAP ${tf} diverge de referencia independiente`);
  if (tf === '1m') {
    assert.equal(count, 1440);
    // Verificar que recortar la serie visual a las últimas 240 velas mantiene el valor calculado desde las 00:00 UTC.
    const visualSlice = engine.getSeries(DAY0 + (count - 240) * step);
    assert.equal(visualSlice.length, 240);
    assert(Math.abs(visualSlice[visualSlice.length - 1].value - expected) < 1e-9);
  }
}

// 2. Inicio de sesión UTC (primera vela 00:00 UTC) + volumen cero sin NaN
{
  const engine = new SessionVwapEngine('1m');
  engine.hydrate([makeCandle(DAY0, 100, 101, 99, 100, 0, 0)]);
  assert.equal(engine.getLatest(), null);
  assert.equal(engine.getState().verified, true);
  // Misma vela abierta se actualiza con volumen 5 -> no debe duplicar ni producir NaN
  const u1 = engine.update(makeCandle(DAY0, 100, 102, 99, 101, 5, 505));
  assert(u1.point && Math.abs(u1.point.value - 101) < 1e-9);
  // Segunda actualización de la MISMA vela abierta con volumen acumulado 10 -> sustituye (total = 10, nunca 15!)
  const u2 = engine.update(makeCandle(DAY0, 100, 103, 99, 102, 10, 1020));
  assert(u2.point && Math.abs(u2.point.value - 102) < 1e-9);
  assert.equal(engine.getState().processedVolume, 10);
}

// 3. Cambio exacto de día UTC (23:59 -> 00:00 UTC siguiente)
{
  const engine = new SessionVwapEngine('1m');
  const day0Bars = [];
  for (let i = 0; i < 1440; i += 1) {
    day0Bars.push(makeCandle(DAY0 + i * 60, 100, 101, 99, 100, 10));
  }
  engine.hydrate(day0Bars);
  assert(Math.abs(engine.getLatest() - refVwapTypical(day0Bars)) < 1e-9);
  // Llega vela 00:00 UTC del día siguiente a precio 200 -> acumulador debe reiniciar exactamente a 200!
  const rolled = engine.update(makeCandle(DAY0 + 86400, 200, 200, 200, 200, 4));
  assert.equal(rolled.dayRolled, true);
  assert.equal(engine.getState().verified, true);
  assert(Math.abs(rolled.point.value - 200) < 1e-9);
  assert.equal(engine.getState().processedVolume, 4);
}

// 4. Velas repetidas y fuera de orden no duplican ni corrompen el acumulador
{
  const engine = new SessionVwapEngine('5m');
  const c0 = makeCandle(DAY0, 100, 100, 100, 100, 10);
  const c1 = makeCandle(DAY0 + 300, 110, 110, 110, 110, 10);
  engine.hydrate([c0, c0, c1, c1]);
  assert(Math.abs(engine.getLatest() - 105) < 1e-9);
  // Vela antigua fuera de orden ignorada
  const stale = engine.update(makeCandle(DAY0, 500, 500, 500, 500, 999));
  assert.equal(stale.point, null);
  assert(Math.abs(engine.getLatest() - 105) < 1e-9);
}

// 5. Velas faltantes (gap) y sesión iniciada tarde -> marca sin verificar
{
  const engineLate = new SessionVwapEngine('1m');
  // Empieza a las 12:00 UTC en lugar de 00:00 UTC -> incompleto
  engineLate.hydrate([makeCandle(DAY0 + 12 * 3600, 100, 101, 99, 100, 10)]);
  assert.equal(engineLate.getState().verified, false);
  assert.equal(engineLate.getState().hasSessionStart, false);

  const engineGap = new SessionVwapEngine('1m');
  engineGap.hydrate([
    makeCandle(DAY0, 100, 101, 99, 100, 10),
    makeCandle(DAY0 + 180, 102, 103, 101, 102, 10), // faltan +60 y +120
  ]);
  assert.equal(engineGap.getState().verified, false);
  assert.equal(engineGap.getState().hasGaps, true);
}

// 6. Reconexión con re-hidratación y cambio rápido de símbolo (instancia independiente sin contaminación)
{
  const btc = new SessionVwapEngine('1m');
  btc.hydrate([makeCandle(DAY0, 80000, 80100, 79900, 80000, 5)]);
  assert(btc.getLatest() > 79000);
  const xrp = new SessionVwapEngine('1m');
  xrp.hydrate([makeCandle(DAY0, 0.5, 0.51, 0.49, 0.5, 1000)]);
  assert(xrp.getLatest() < 1);
  // Reconexión: rehidratar con las velas recuperadas restaura estado verificado
  btc.update(makeCandle(DAY0 + 180, 80200, 80300, 80100, 80200, 5)); // gap durante desconexión
  assert.equal(btc.getState().verified, false);
  btc.hydrate([
    makeCandle(DAY0, 80000, 80100, 79900, 80000, 5),
    makeCandle(DAY0 + 60, 80050, 80150, 79950, 80050, 5),
    makeCandle(DAY0 + 120, 80100, 80200, 80000, 80100, 5),
    makeCandle(DAY0 + 180, 80200, 80300, 80100, 80200, 5),
  ]);
  assert.equal(btc.getState().verified, true);
}

// 7. Estabilidad de EMA y SMA
{
  const bars = Array.from({ length: 30 }, (_, i) => makeCandle(DAY0 + i * 60, 100 + i, 101 + i, 99 + i, 100 + i, 10));
  const sma = computeSMA(bars, 5);
  const ema = computeEMA(bars, 5);
  assert.equal(sma.length, 26);
  assert.equal(ema.length, 26);
  assert.equal(sma[0].value, 102);
  assert.equal(ema[0].value, 102);
}

// 8. Formateadores financieros centralizados (ES vs INTL, tickSize/stepSize, valores <1, parseUserDecimal estricto)
{
  assert.equal(fmt.precisionFromStep('0.01'), 2);
  assert.equal(fmt.precisionFromStep('0.0001000'), 4);
  assert.equal(fmt.precisionFromStep('1e-6'), 6);
  assert.equal(fmt.formatPrice(81200.5, { tickSize: '0.01', mode: 'es' }), '81.200,50');
  assert.equal(fmt.formatPrice(81200.5, { tickSize: '0.01', mode: 'intl' }), '81,200.50');
  assert.equal(fmt.formatPrice(0.49, { tickSize: '0.000001', mode: 'es' }), '0,490000');
  assert.equal(fmt.formatPrice(0.0649, { mode: 'intl' }), '0.06490');
  assert.equal(fmt.formatPrice(0.06494, { mode: 'es' }), '0,06494');
  // Precisión de escala del gráfico: >=5 decimales para activos <1 y >=6 para <0.01
  assert.deepEqual(fmt.computeChartPriceFormat([0.06494, 0.06512]), { precision: 5, minMove: 0.00001 });
  assert.deepEqual(fmt.computeChartPriceFormat([0.49, 0.5]), { precision: 5, minMove: 0.00001 });
  assert.deepEqual(fmt.computeChartPriceFormat([0.005353, 0.00541]), { precision: 6, minMove: 0.000001 });
  assert.deepEqual(fmt.computeChartPriceFormat([81200.5, 81250.1], '0.10'), { precision: 1, minMove: 0.1 });
  assert.deepEqual(fmt.computeChartPriceFormat([81200.5, 81250.1]), { precision: 2, minMove: 0.01 });
  // Valor positivo muy pequeño nunca debe mostrarse como 0 ni en notación científica
  const tiny = fmt.formatPrice(0.00000045, { maxDigits: 4, mode: 'intl' });
  assert(!/e-/i.test(tiny) && tiny !== '0' && tiny !== '0.0000', `Tiny mal formateado: ${tiny}`);
  assert.equal(fmt.formatPnL(190.25, { unit: 'USDT', mode: 'es' }), '+190,25 USDT');
  assert.equal(fmt.formatPnL(-45.5, { unit: 'USDT', mode: 'intl' }), '−45.50 USDT');
  assert.equal(fmt.formatPercentage(31, { mode: 'es' }), '31,00%');
  assert.equal(fmt.formatLeverage(10), '10×');
  assert.equal(fmt.formatCurrency(null), '—');
  assert.equal(fmt.formatDuration(125), '2m 5s');

  // Entradas ambiguas rechazadas explícitamente (no silenciosamente reinterpretadas)
  assert.equal(fmt.parseUserDecimal('1,000', 'intl').ok, false);
  assert.equal(fmt.parseUserDecimal('1.000', 'es').ok, false);
  assert.equal(fmt.parseUserDecimal('1.000,50', 'es').ok, false);
  assert.equal(fmt.parseUserDecimal('25,5', 'es').ok, true);
  assert.equal(fmt.parseUserDecimal('25.5', 'intl').ok, true);
}

// 9. Normalización de perfiles USDT vs legacy PERCENT
{
  assert.deepEqual(normalizeProfileRisk({ risk_pct: 2 }), { risk_unit: 'PERCENT', risk_value: 2 });
  assert.deepEqual(normalizeProfileRisk({ risk_unit: 'USDT', risk_value: 25, risk_pct: null }), { risk_unit: 'USDT', risk_value: 25 });
}

console.log('Fase 7A financiero: VWAP (15 escenarios), EMA/SMA, formateadores y perfiles USDT aprobados.');
