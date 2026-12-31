import assert from 'node:assert/strict';
import test from 'node:test';
import { movePosition, positionError, positionStats, roundLevel } from '../components/terminal/chartPosition.ts';

const base = {
  kind: 'long', entry: 50000, target: 52000, stop: 49000, start: 1, end: 2,
  riskPct: 1, leverage: 5, mode: 'stop', rebuys: 0, distance: 0.5,
};

for (const kind of ['long', 'short']) {
  const sign = kind === 'long' ? 1 : -1;
  const drawing = { ...base, kind, target: base.entry + sign * 2000, stop: base.entry - sign * 1000 };

  test(`${kind}: importe fijo y stop a ganancia mantienen el tamaño inicial`, () => {
    const fixed = { ...drawing, riskUsdt: 12.5 };
    const be = movePosition(fixed, { stop: fixed.entry });
    const profit = movePosition(be, { stop: fixed.entry + sign * 500 });
    assert.equal(positionStats(fixed).qty, 0.0125);
    assert.equal(positionStats(be, 4000).stopPnl + 0, 0);
    assert.equal(positionStats(profit, 5000).qty, 0.0125);
    assert.equal(positionStats(profit).stopPnl, 6.25);
    assert.equal(positionStats({ ...fixed, riskUsdt: 0 }, 1000), null);
    assert.equal(positionStats(movePosition(profit, { stop: fixed.target })), null);
    assert.equal(positionStats({ ...profit, mode: 'coverage' }), null);
    assert.equal(movePosition(profit, { stop: fixed.stop }).initialStop, undefined);
  });

  test(`${kind}: tamaño por riesgo, margen y objetivo`, () => {
    const s = positionStats(drawing, 1000);
    assert.deepEqual([s.qty, s.notional, s.margin, s.reward, s.risk, s.rr], [0.01, 500, 100, 20, 10, 2]);
    assert.equal(s.cleanTarget, base.entry + sign * 1500);
    assert.equal(positionStats({ ...drawing, leverage: 10 }, 1000).qty, s.qty);
    assert.equal(positionStats({ ...drawing, capital: 2000 }, 1000).risk, 20);
    assert.equal(positionStats(drawing, null), null);
  });

  test(`${kind}: cobertura con recompras de pesos 1, 1 y 2`, () => {
    const plan = { ...drawing, mode: 'coverage', rebuys: 2 };
    const s = positionStats(plan, 1000);
    const first = base.entry * (1 - sign * 0.005);
    const second = first * (1 - sign * 0.005);
    assert.ok(Math.abs(s.avg - (base.entry + first + 2 * second) / 4) < 1e-8);
    assert.equal(s.totalQty, 4 * s.qty);
    assert.ok(Math.abs(s.totalQty * Math.abs(s.avg - plan.stop) - 10) < 1e-8);
    assert.ok(Math.abs(s.rr - s.reward / s.risk) < 1e-8);
    assert.equal(s.priceRatio, 2);
    assert.ok(s.rr < s.priceRatio);
    assert.equal(positionStats({ ...plan, distance: 3 }, 1000), null);
    assert.equal(positionStats({ ...plan, mode: 'stop' }, 1000).levels.length, 0);
  });

  test(`${kind}: rechaza niveles invertidos y valores fuera de rango`, () => {
    for (const invalid of [{ stop: drawing.target }, { target: drawing.entry }, { riskPct: 51 },
      { riskPct: 0 }, { capital: -1 }, { leverage: 1.5 }, { rebuys: 3 }, { end: 1 }]) {
      assert.ok(positionError({ ...drawing, ...invalid }));
      assert.equal(positionStats({ ...drawing, ...invalid }, 1000), null);
    }
  });
}

test('redondeo de precios al paso del contrato', () => {
  assert.equal(roundLevel(0.00001426, '0.0000001'), 0.0000143);
  assert.equal(roundLevel(101.19, '0.25'), 101.25);
});
