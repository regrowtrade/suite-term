import assert from 'node:assert/strict';
import test from 'node:test';
import {
  balanceBefore, dailySessions, ledger, monthReport, overdrawn, summarize, validUSD,
} from '../app/lib/capital.ts';

const date = (day, hour = 12) => new Date(2027, 0, day, hour);
const close = (day, pnl, extra = {}) => ({
  id: day, entryDate: date(day, 9), exitDate: date(day), exitPrice: null, pnl: String(pnl), ...extra,
});
const cash = (day, amount, extra = {}) => ({
  id: day, amount: String(amount), occurredAt: date(day, 16), voidedAt: null, ...extra,
});

test('retirar ganancias, break even con retiro y pérdida con retiro', () => {
  for (const [pnl, withdrawal, balance, pct, dd] of [
    [20, -20, 1000, 2, 0], [0, -10, 990, 0, 0], [-20, -10, 970, -2, 2],
  ]) {
    const events = ledger(1000, [close(1, pnl)], [cash(1, withdrawal)]);
    const s = summarize(1000, events);
    assert.equal(s.pnl, pnl);
    assert.equal(s.balance, balance);
    assert.equal(s.returnPct, pct);
    assert.equal(s.drawdown, dd);
    assert.equal(balanceBefore(events, 1000, +date(2)), balance);
  }
});

test('semana completa y apertura real de un rango posterior', () => {
  const events = ledger(1000, [20, 0, -19.8, 28.81, 19.78].map((n, i) => close(i + 1, n)).reverse(),
    [cash(3, -10), cash(1, -20), cash(2, -10)]);
  const report = monthReport(1000, events, '2027-01');
  assert.deepEqual(report.days.map(d => d.opening), [1000, 1000, 990, 960.2, 989.01]);
  assert.equal(report.pnl, 48.79);
  assert.equal(report.balance, 1008.79);
  assert.equal(report.withdrawals, 40);
  assert.equal(report.returnPct.toFixed(2), '5.02');
  assert.equal(report.drawdown, 2);
  assert.deepEqual([report.wins, report.even, report.losses], [3, 1, 1]);
  const start = +date(4, 0);
  const range = summarize(balanceBefore(events, 1000, start), events.filter(e => e.at >= start));
  assert.equal(range.opening, 960.2);
  assert.equal(range.balance, report.balance);
  assert.equal(range.pnl, 48.59);
});

test('depósito intradía entre cierres, sin doble descuento de costes', () => {
  const events = ledger(1000, [
    close(1, -200, { id: 2, exitDate: date(1, 18), entryDate: date(1, 7) }),
    close(1, 100, { commission: '-2', fundingFee: '0.5' }),
  ], [cash(1, 900)]);
  const s = summarize(1000, events);
  assert.equal(s.balance, 1800);
  assert.equal(s.pnl, -100);
  assert.equal(s.grossProfit, 101.5);
  assert.equal(s.grossLoss, -200);
  assert.equal(s.returnPct, -1);
  assert.equal(s.drawdown, 10);
  assert.deepEqual(s.chart.map(p => p.returnPct), [0, 10, 10, -1]);
});

test('mes sin operaciones, traspaso entre meses y retiros anulados', () => {
  const events = ledger(1000, [close(31, 50), close(32, 0, { pnl: null, status: 'OPEN' }),
    close(33, -20, { isHedge: true, hedgeTriggered: true, hedgeStatus: 'MANAGING' })],
    [cash(31, -20, { voidedAt: date(32) }), cash(32, -30, { occurredAt: date(32, 0) })]);
  const feb = monthReport(1000, events, '2027-02');
  assert.equal(feb.opening, 1050);
  assert.equal(feb.balance, 1020);
  assert.equal(feb.count, 0);
  assert.equal(feb.even, 0);
  assert.equal(feb.drawdown, 0);
  assert.equal(monthReport(1000, events, '2027-03').opening, 1020);
  assert.equal(dailySessions(1000, events)[1].traded, false);
});

test('un retiro retroactivo debe respetar los retiros posteriores', () => {
  assert.equal(overdrawn(ledger(100, [], [cash(2, -90), cash(3, 50), cash(1, -11)])), true);
  assert.equal(overdrawn(ledger(100, [], [cash(2, -90), cash(3, 50), cash(1, -10)])), false);
  assert.equal(overdrawn(ledger(0.3, [], [cash(1, -0.1), cash(2, -0.2)])), false);
});

test('cuenta sin capital inicial y reinicio tras retiro total', () => {
  const events = ledger(0, [close(2, 10), close(4, 20)], [cash(1, 100), cash(2, -110), cash(3, 200)]);
  assert.equal(summarize(0, events).returnPct, 21);
  assert.equal(summarize(0, ledger(0, [close(1, 10)], [])).returnPct, null);
  assert.equal(summarize(100, ledger(100, [close(1, -100)], [])).drawdown, 100);
});

test('solo se admiten importes USD finitos y con hasta dos decimales', () => {
  for (const value of ['-1', '', 'NaN', 'Infinity', '1.001', '1e2', '9999999999999', null]) {
    assert.equal(validUSD(value), false);
  }
  assert.equal(validUSD('0.01'), true);
});
