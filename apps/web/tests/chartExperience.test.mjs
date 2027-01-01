import assert from 'node:assert/strict';
import test from 'node:test';
import { candleEnd, matchingStudies, parseStudies, toggleStudy } from '../components/terminal/chartStudies.ts';
import { fibLevels } from '../components/terminal/chartFibonacci.ts';
import { computeEmaCross } from '../app/lib/chartIndicators.ts';

test('EMA 7/25: los puntos usan las dos medias que se cruzan, sin depender de las mechas', () => {
  const candles = [...Array(25).fill(100), 110, 80].map((close, time) => ({
    time, open: 100, high: 150, low: 50, close, volume: 1,
  }));
  const { crosses } = computeEmaCross(candles);
  assert.deepEqual(crosses.map(c => [c.direction, c.from.time, c.to.time]), [
    ['bull', 24, 25], ['bear', 25, 26],
  ]);
  assert.equal(crosses[0].from.fast, crosses[0].from.slow);
  assert.ok(crosses[1].from.fast > crosses[1].from.slow);
  assert.ok(crosses[1].to.fast < crosses[1].to.slow);
});

test('Fibonacci: 0.66 pertenece al retroceso, también en sentido inverso', () => {
  const levels = fibLevels(100, 200);
  assert.equal(levels.find(l => l.ratio === 0.66).price, 134);
  assert.deepEqual(fibLevels(100, 200, [1, 0.66, 0, 0.66], true).map(l => l.price), [100, 166, 200]);
  assert.deepEqual(fibLevels(200, 100, [0, 0.705, 1.5]).map(l => l.price), [100, 170.5, 250]);
});

test('Una configuración anterior conserva los indicadores desactivados y los niveles', () => {
  const prefs = parseStudies('{"vwap":false,"emaCross":false,"emaPeriod":9,"showLevels":false}');
  assert.equal(prefs.vwap, false);
  assert.equal(prefs.emaCross, false);
  assert.equal(prefs.emaPeriod, 9);
  assert.equal(prefs.showLevels, false);
  assert.deepEqual(prefs.hidden, []);
});

test('Ocultar un indicador conserva sus parámetros; quitarlo limpia su visibilidad', () => {
  const prefs = parseStudies('{"ema":true,"emaPeriod":25}');
  const hidden = parseStudies(JSON.stringify({ ...prefs, ...toggleStudy(prefs, 'ema', true) }));
  assert.equal(hidden.ema, true);
  assert.deepEqual(hidden.hidden, ['ema']);
  const removed = { ...hidden, ...toggleStudy(hidden, 'ema') };
  assert.equal(removed.ema, false);
  assert.equal(removed.emaPeriod, 25);
  assert.deepEqual(removed.hidden, []);
});

test('La búsqueda permite nombres y abreviaturas y tolera tildes', () => {
  assert.deepEqual(matchingStudies(' EMA '), ['emaCross', 'ema']);
  assert.deepEqual(matchingStudies('sesion'), ['vwap']);
  assert.deepEqual(matchingStudies('bb'), ['boll']);
  assert.deepEqual(matchingStudies('inexistente'), []);
});

test('Preferencias dañadas no introducen períodos inválidos ni indicadores desconocidos', () => {
  const defaults = parseStudies(null);
  assert.deepEqual(parseStudies('{'), defaults);
  assert.deepEqual(parseStudies('{"emaPeriod":3.5,"smaPeriod":201,"bollStd":0,"hidden":["sma","otra"]}'), defaults);
});

test('La cuenta regresiva y el salto de vela mensual usan el calendario UTC', () => {
  const epoch = text => Date.parse(text) / 1000;
  for (const [start, end] of [['2027-01-01','2027-02-01'],['2028-02-01','2028-03-01'],['2027-12-01','2028-01-01']]) {
    assert.equal(candleEnd(epoch(start), '1M', 2592000), epoch(end));
  }
  assert.equal(candleEnd(900, '3m', 180), 1080);
});
