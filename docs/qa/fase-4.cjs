// Desde apps/web, después del build. Requiere Playwright, Chrome y esbuild; intercepta toda la red.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

async function bundle() {
  const result = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import Terminal from './app/(main)/terminal/page';
      import {EngineProvider} from './app/hooks/useEngineStream';
      import {TelemetryHeader} from './components/terminal/TelemetryHeader';
      createRoot(document.getElementById('app')).render(<EngineProvider>
        <TelemetryHeader onOpenMobileMenu={()=>{}} onOpenCommandPalette={()=>{}}/>
        <main className="flex-1 min-w-0 p-4 md:p-6 overflow-y-auto overflow-x-clip"><Terminal/></main>
      </EngineProvider>)` },
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, write: false, bundle: true,
    plugins: [{ name: 'offline', setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'nav', namespace: 'fake' }));
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: `
        export const useSearchParams=()=>new URLSearchParams('symbol=SOLUSDT');
        export const usePathname=()=>'/terminal';` }));
      b.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'style' }));
      b.onLoad({ filter: /.*/, namespace: 'style' }, () => ({ contents: '' }));
    } }],
  });
  return result.outputFiles[0].text;
}

function makeEstimate(p) {
  const entry = Number(p.entry_price) > 0 ? Number(p.entry_price) : 3500;
  const leverage = Number(p.leverage) > 0 ? Number(p.leverage) : 10;
  const trigger = Number(p.trigger_price) > 0 ? Number(p.trigger_price) : Number((entry * 0.9).toFixed(4));
  const count = Number(p.num_recompras) || 0;
  const totalRaw = 100 / entry;
  const qty = Math.max(0.00000001, Number((totalRaw / (count + 1)).toFixed(8)));
  const levels = [];
  for (let index = 0; index <= count; index += 1) {
    const price = index === 0 ? entry : Number((entry * (1 - 0.03 * index)).toFixed(4));
    levels.push({ tag: index === 0 ? 'Entrada' : `Recompra ${index}`, qty, price, notional: Number((price * qty).toFixed(6)) });
  }
  const totalQty = Number((qty * (count + 1)).toFixed(8));
  const notional = levels.reduce((sum, level) => sum + level.notional, 0);
  const avg = notional / totalQty;
  const risk = Math.max(0.01, Number((notional - trigger * totalQty).toFixed(4)));
  const gross = Number((notional + trigger * totalQty).toFixed(4));
  const margin = Number((gross / leverage).toFixed(4));
  const cleanTp = Number((entry + 1.5 * (entry - trigger)).toFixed(4));
  return {
    ...p, mode: p.sizing_mode, valid: true, errors: [], balance: 1000, leverage,
    entry_price: entry, entry_qty: qty, entry_margin: Number((entry * qty / leverage).toFixed(4)),
    levels, total_qty: totalQty, entry_notional: Number((entry * qty).toFixed(4)),
    total_notional: Number(notional.toFixed(4)), avg_price: Number(avg.toFixed(6)),
    trigger_price: trigger, risk_usd_target: 10, risk_usd_effective: risk,
    total_margin: margin, clean_tp: { price: cleanTp, pct: 15, risk_distance: entry - trigger },
    summary: {
      gross: String(gross), margin: String(margin),
      initial_margin: String(Number((entry * qty / leverage).toFixed(4))),
      target: '10', risk: String(risk), over_target: false,
    },
  };
}

async function run(browser, js, css, width) {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load|net::ERR/.test(msg.text())) errors.push(msg.text());
  });

  const now = Date.now();
  const iso = (offset = 0) => new Date(now - offset).toISOString();
  const round = (value, digits = 4) => Number(Number(value).toFixed(digits));

  const simOrder = (id, values = {}) => ({
    id, symbol: 'SOLUSDT', kind: 'order', role: 'rebuy', role_label: 'Recompra',
    side: 'BUY', position_side: 'LONG', type: 'LIMIT', status: 'NEW', price: '97',
    trigger_price: null, quantity: '1', executed_qty: '0', average_price: null,
    reduce_only: false, close_position: false, created_at: now - 10000, updated_at: now - 1000,
    ...values,
  });

  function initialFixture() {
    const wallet = 999.9;
    const position = {
      symbol: 'SOLUSDT',
      long: {
        symbol: 'SOLUSDT', side: 'LONG', positionSide: 'LONG', amount: 2, entryPrice: 98.5,
        markPrice: 105, liquidationPrice: null, unrealizedProfit: 13, leverage: 10, notional: 210,
      },
      short: null, unrealizedProfit: 13, markPrice: 105, leverage: 10, phase: 'PROTECTED',
      protection: {
        confirmed: true, exit_strategy: null, symbol: 'SOLUSDT', direction: 'LONG',
        risk_pct: 1, risk_usd: 17, dist_pct: 3, num_recompras: 1, entry_price: 100,
        entry_qty: 1, total_qty: 2, avg_price: 98.5, trigger_price: 90,
        entry_order_ids: [1], recompra_order_ids: [2], protection_order_id: 4,
        working_type: 'MARK_PRICE', rearm_pending: 0, clean_tp_enabled: 1, status: 'ACTIVE',
        created_at: iso(120000), updated_at: iso(1000),
      },
      hedge: null,
      tp: {
        confirmed: true, symbol: 'SOLUSDT', side: 'LONG', take_profit: 12.94,
        order_id: 5, entry_price: 98.5, mode: 'clean', status: 'ACTIVE',
      },
      openOrdersCount: 2, simulated: true,
    };
    return {
      nextOrderId: 10, entries: 1, entriesPaused: false, sessionBaseline: 1000,
      account: {
        walletBalance: wallet, marginBalance: 1012.9, initialMargin: 19.7,
        unrealizedProfit: 13, availableBalance: 993.2, marginRatio: 1.95,
      },
      positions: [position],
      simulation: {
        initial_balance: '1000', balance: String(wallet), equity: '1012.9', available: '993.2',
        fee_rate: '0.0005',
        open_orders: [
          simOrder(4, {
            kind: 'algo', role: 'coverage', role_label: 'Cobertura', side: 'SELL',
            position_side: 'SHORT', type: 'STOP_MARKET', price: null, trigger_price: '90',
            quantity: '2', created_at: now - 90000,
          }),
          simOrder(5, {
            role: 'tp', role_label: 'Auto-TP', side: 'SELL', position_side: 'LONG',
            price: '111.25', quantity: '2', reduce_only: true, created_at: now - 80000,
          }),
        ],
        history: [
          simOrder(2, {
            status: 'FILLED', price: '97', executed_qty: '1', average_price: '97', created_at: now - 100000,
          }),
          simOrder(1, {
            role: 'entry', role_label: 'Entrada', status: 'FILLED', price: '100',
            quantity: '1', executed_qty: '1', average_price: '100', created_at: now - 120000,
          }),
        ],
        trades: [{
          id: 'sim-trade-old', symbol: 'ETHUSDT', direction: 'LONG', qty: '0.05',
          entry_price: '3200', exit_price: '3400', gross_pnl: '10', fees: '0.63',
          net_pnl: '9.37', reason: 'TP', opened_at: iso(600000), closed_at: iso(300000),
        }],
      },
      journal: [
        {
          id: 'j1', account: 'Simulación', category: 'SIMULATION', severity: 'success', symbol: 'SOLUSDT',
          title: 'Recompra simulada ejecutada', detail: '1 SOLUSDT @ 97 · promedio 98.5 (simulación).',
          payload: {}, created_at: iso(60000),
        },
        {
          id: 'j2', account: 'Simulación', category: 'SIMULATION', severity: 'success', symbol: 'SOLUSDT',
          title: 'Entrada simulada abierta', detail: 'LONG 1 SOLUSDT @ 100 · 10x · cartera virtual.',
          payload: {}, created_at: iso(120000),
        },
        {
          id: 'j3', account: 'Simulación', category: 'SESSION', severity: 'warning', symbol: null,
          title: 'Nueva sesión iniciada', detail: 'Línea base 1000 USDT · jornada UTC 2026-12-24.',
          payload: {}, created_at: iso(300000),
        },
      ],
      limits: {
        trade: '25', aggregate: '100', exposure: '2000', leverage: '20', positions: '3',
        daily_loss: '15', daily_trades: '5', balance_reserve: '500',
      },
    };
  }

  let fixture = initialFixture();
  const changeRequests = [];
  const limitRequests = [];
  const previews = new Map();
  let simPlan = null;
  let closeRequests = 0;
  let resetSimCalls = 0;
  let socket = null;
  let timer = null;

  const numeric = (value) => Number(value || 0);
  const sessionView = () => {
    const wallet = Number(fixture.account.walletBalance);
    const baseline = Number(fixture.sessionBaseline);
    const pnl = round(wallet - baseline, 4);
    const loss = round(Math.max(0, baseline - wallet), 4);
    const blocked = [];
    if (loss >= Number(fixture.limits.daily_loss || Infinity)) blocked.push('Pérdida máxima de sesión alcanzada.');
    if (fixture.limits.daily_trades && fixture.entries >= Number(fixture.limits.daily_trades)) {
      blocked.push(`Límite de ${fixture.limits.daily_trades} entrada(s) de sesión alcanzado.`);
    }
    return {
      status: 'active', error: null, id: 'sess-1', date: '2026-12-24', started_at: iso(3600000),
      baseline_wallet: String(baseline), current_wallet: String(wallet), pnl: String(pnl), loss: String(loss),
      entries: fixture.entries, blocked,
    };
  };

  const currentState = () => {
    const gross = fixture.positions.reduce((sum, p) => sum + (p.long || p.short).notional, 0);
    const net = fixture.positions.reduce((sum, p) => {
      const leg = p.long || p.short;
      return sum + (leg.side === 'LONG' ? leg.notional : -leg.notional);
    }, 0);
    const openRisk = fixture.positions.length === 0 ? 0
      : fixture.positions.every((p) => p.protection) ? fixture.positions.reduce((sum, p) => sum + p.protection.risk_usd, 0)
      : null;
    return {
      dry_run: true, fresh: true, profiles: { revision: 0, items: [] },
      pending_entries: [], working_entries: [], as_of: Date.now(), sent_at: Date.now(),
      account: fixture.account,
      positions: fixture.positions.map((p) => ({
        ...p,
        openOrdersCount: fixture.simulation.open_orders.filter((o) => o.symbol === p.symbol).length,
      })),
      active_counts: {
        positions: fixture.positions.length,
        protections: fixture.positions.filter((p) => p.protection).length,
        hedges: 0,
        tp_monitors: fixture.positions.filter((p) => p.tp).length,
      },
      safety: {
        account: 'Simulación', context: 'qa4', actions: [], limits: fixture.limits, equity_loss: fixture.equityStatus,
        entries: fixture.entriesPaused, automation: false,
        exposure: { gross: String(gross), net: String(net), open: openRisk === null ? null : String(openRisk) },
      },
      watchdog: { status: 'ok', latency_ms: 35 },
      config: { risk_pct: 1, dist_pct: 3, num_recompras: 2, working_type: 'MARK_PRICE' },
      radar_config: { enabled: false }, journal_link: { user_id: null, account_id: null },
      vigilante_enabled: false, notifications: [],
      simulation: fixture.simulation, session: sessionView(), journal: fixture.journal,
    };
  };
  const frame = () => currentState();
  const push = () => { if (socket) socket.send(JSON.stringify({ type: 'state_snapshot', data: frame() })); };
  const journal = (category, severity, symbol, title, detail) => {
    fixture.journal.unshift({
      id: `j-${fixture.journal.length + 1}`, account: 'Simulación', category, severity, symbol,
      title, detail, payload: {}, created_at: new Date().toISOString(),
    });
  };

  await page.routeWebSocket('**/*', (ws) => {
    assert.equal(ws.url(), 'wss://qa.invalid/stream');
    socket = ws;
    timer = setInterval(push, 2500);
  });

  const addSimulatedPosition = (plan) => {
    const symbol = plan.symbol;
    const entry = plan.entry_price;
    const qty = plan.entry_qty;
    const leverage = plan.leverage;
    const idEntry = fixture.nextOrderId++;
    fixture.simulation.history.unshift(simOrder(idEntry, {
      symbol, role: 'entry', role_label: 'Entrada', status: 'FILLED', price: String(entry),
      quantity: String(qty), executed_qty: String(qty), average_price: String(entry),
    }));
    const rebuyOrders = [];
    plan.levels.slice(1).forEach((level, index) => {
      rebuyOrders.push(simOrder(fixture.nextOrderId++, {
        symbol, role: 'rebuy', role_label: 'Recompra', price: String(level.price),
        quantity: String(level.qty), id: fixture.nextOrderId - 1,
      }));
      void index;
    });
    const coverage = simOrder(fixture.nextOrderId++, {
      symbol, kind: 'algo', role: 'coverage', role_label: 'Cobertura', side: 'SELL',
      position_side: 'SHORT', type: 'STOP_MARKET', price: null,
      trigger_price: String(plan.trigger_price), quantity: String(qty),
    });
    const tpOrder = simOrder(fixture.nextOrderId++, {
      symbol, role: 'tp', role_label: 'Auto-TP', side: 'SELL', position_side: 'LONG',
      price: String(plan.clean_tp ? plan.clean_tp.price : entry * 1.15), quantity: String(qty),
      reduce_only: true,
    });
    fixture.simulation.open_orders.push(...rebuyOrders, coverage, tpOrder);
    const fee = round(entry * qty * 0.0005, 6);
    const margin = round(entry * qty / leverage, 4);
    fixture.account.walletBalance = round(Number(fixture.account.walletBalance) - fee, 4);
    fixture.account.initialMargin = round(Number(fixture.account.initialMargin) + margin, 4);
    fixture.account.availableBalance = round(Number(fixture.account.availableBalance) - margin, 4);
    fixture.account.marginBalance = round(Number(fixture.account.walletBalance) + Number(fixture.account.unrealizedProfit), 4);
    fixture.simulation.balance = String(fixture.account.walletBalance);
    fixture.simulation.equity = String(fixture.account.marginBalance);
    fixture.simulation.available = String(fixture.account.availableBalance);
    fixture.positions.push({
      symbol,
      long: {
        symbol, side: plan.direction, positionSide: plan.direction, amount: qty, entryPrice: entry,
        markPrice: entry, liquidationPrice: null, unrealizedProfit: 0, leverage, notional: entry * qty,
      },
      short: null, unrealizedProfit: 0, markPrice: entry, leverage, phase: 'PROTECTED',
      protection: {
        confirmed: true, exit_strategy: null, symbol, direction: plan.direction,
        risk_pct: plan.risk_pct, risk_usd: Number(plan.risk_usd_effective), dist_pct: plan.dist_pct,
        num_recompras: plan.num_recompras, entry_price: entry, entry_qty: qty, total_qty: qty,
        avg_price: entry, trigger_price: plan.trigger_price, entry_order_ids: [idEntry],
        recompra_order_ids: rebuyOrders.map((o) => o.id), protection_order_id: coverage.id,
        working_type: plan.working_type, rearm_pending: 0, clean_tp_enabled: 1, status: 'ACTIVE',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
      hedge: null,
      tp: {
        confirmed: true, symbol, side: plan.direction, take_profit: 15, order_id: tpOrder.id,
        entry_price: entry, mode: 'clean', status: 'ACTIVE',
      },
      openOrdersCount: rebuyOrders.length + 2, simulated: true,
    });
    fixture.entries += 1;
    journal('SIMULATION', 'success', symbol, 'Entrada simulada abierta',
      `${plan.direction} ${qty} ${symbol} @ ${entry} · ${leverage}x · cartera virtual.`);
  };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <html data-mode="dark" class="dark"><meta charset="utf-8"><body>
        <div class="text-xs px-4 py-1 text-muted">QA fase 4 / Datos ficticios · Red interceptada</div>
        <div id="app"></div></body></html>` });
    }
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(p)) return route.fulfill({ path: 'public' + p });
    if (!p.startsWith('/api/engine/')) return route.abort();
    let json = {};
    if (p.endsWith('/state')) {
      json = frame();
    } else if (p.endsWith('/ws-token')) {
      json = { wsUrl: 'wss://qa.invalid/stream', ticket: 'qa' };
    } else if (p.includes('/ticker/')) {
      const sym = p.split('/').at(-1);
      json = { symbol: sym, price: sym === 'ETHUSDT' ? 3500 : 105, time: Date.now() };
    } else if (p.endsWith('/symbols')) {
      json = {
        symbols: ['ADAUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT']
          .map((symbol) => ({ symbol, tickSize: '0.01', stepSize: '0.1', minQty: '0.1', minNotional: '5' })),
      };
    } else if (p.endsWith('/market/quotes')) {
      const requested = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
      const prices = { SOLUSDT: 105, BTCUSDT: 80100, ETHUSDT: 3500, BNBUSDT: 600, DOGEUSDT: 0.2, ADAUSDT: 0.7, XRPUSDT: 0.5 };
      const quotes = requested.filter((item) => prices[item] !== undefined)
        .map((item) => ({ symbol: item, price: prices[item], time: Date.now() }));
      json = { quotes, missing: requested.filter((item) => !quotes.some((q) => q.symbol === item)), as_of: Date.now() };
    } else if (p.endsWith('/entry/estimate') && req.method() === 'POST') {
      json = makeEstimate(req.postDataJSON());
    } else if (p.endsWith('/entry/preview') && req.method() === 'POST') {
      const body = req.postDataJSON();
      const plan = makeEstimate(body);
      const plan_id = `qa-plan-${previews.size + 1}`;
      previews.set(plan_id, { ...plan, plan_id, expires_at: Date.now() + 30000 });
      changeRequests.push({ route: 'preview', body });
      json = previews.get(plan_id);
    } else if (p.endsWith('/entry/execute') && req.method() === 'POST') {
      const body = req.postDataJSON();
      assert.equal(body.plan_id.startsWith('qa-plan-'), true);
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      const plan = makeEstimate(body);
      addSimulatedPosition(plan);
      changeRequests.push({ route: 'execute', body });
      json = { ...plan, dry_run: true, simulation: { opened: true } };
    } else if (p.endsWith('/simulation/close/preview') && req.method() === 'POST') {
      const target = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      const pos = fixture.positions.find((item) => item.symbol === target.symbol);
      if (!pos) return route.fulfill({ status: 400, json: { detail: 'No hay posiciones simuladas para esta acción.' } });
      const leg = target.leg || 'LONG';
      const data = leg === 'LONG' ? pos.long : pos.short;
      const before = Number(data.amount);
      const closeQty = target.percent ? round(before * target.percent / 100, 8) : Number(target.quantity);
      const after = round(before - closeQty, 8);
      const mark = Number(data.markPrice);
      const avg = Number(data.entryPrice);
      const gross = (leg === 'LONG' ? mark - avg : avg - mark) * closeQty;
      const fee = mark * closeQty * 0.0005;
      const paid = avg * closeQty * 0.0005;
      simPlan = {
        plan_id: `qa-sim-${Date.now()}`, expires_at: Date.now() + 30000, mode: 'SIM',
        rows: [{
          symbol: pos.symbol, leg, before: String(before), close: String(closeQty), after: String(after),
          mark_price: String(mark), average_price: String(avg),
          entry_fee: String(paid), estimated_pnl: String(round(gross - fee - paid, 8)), estimated_fee: String(fee),
        }],
        total_estimated_pnl: String(round(gross - fee - paid, 8)),
      };
      json = simPlan;
    } else if (p.endsWith('/simulation/close/execute') && req.method() === 'POST') {
      const body = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      assert.equal(body.plan_id, simPlan.plan_id);
      closeRequests += 1;
      const rows = simPlan.rows.map((row) => {
        const pos = fixture.positions.find((item) => item.symbol === row.symbol);
        if (!pos) throw new Error('posición ausente');
        const legData = row.leg === 'LONG' ? pos.long : pos.short;
        legData.amount = Number(row.after);
        if (Number(row.after) === 0) {
          fixture.positions = fixture.positions.filter((item) => item.symbol !== row.symbol);
          fixture.simulation.open_orders = fixture.simulation.open_orders.filter((o) => o.symbol !== row.symbol);
        } else {
          pos.protection.total_qty = Number(row.after);
          pos.protection.entry_qty = Number(row.after);
          fixture.simulation.open_orders.forEach((o) => {
            if (o.symbol === row.symbol && o.role !== 'rebuy') o.quantity = row.after;
          });
        }
        const trade = {
          id: `sim-trade-${fixture.nextOrderId++}`, symbol: row.symbol, direction: row.leg, qty: row.close,
          entry_price: row.average_price, exit_price: row.mark_price, gross_pnl: '0',
          fees: String(Number(row.estimated_fee) + Number(row.entry_fee)), net_pnl: row.estimated_pnl, reason: 'MANUAL',
          opened_at: new Date().toISOString(), closed_at: new Date().toISOString(),
        };
        fixture.simulation.trades.unshift(trade);
        journal('SIMULATION', 'info', row.symbol, 'Cierre simulado ejecutado',
          `${row.leg} ${row.close} ${row.symbol} @ ${row.mark_price} · neto ${row.estimated_pnl} USDT (simulación).`);
        return {
          symbol: row.symbol, leg: row.leg, close: row.close, after: row.after,
          realized_pnl: row.estimated_pnl, message: `Cierre ${row.leg} ${row.close} verificado en cartera virtual.`,
        };
      });
      json = {
        status: 'VERIFIED', updated_at: new Date().toISOString(), rows,
        message: `Cierre simulado verificado para ${rows.length} posición(es).`,
      };
    } else if (p.endsWith('/safety/equity-baseline') && req.method() === 'POST') {
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      assert.equal(req.postDataJSON().confirmation, 'INICIAR EQUITY');
      fixture.equityStatus = {
        status: 'verified', baseline_equity: '1000', current_equity: '990',
        loss: '10', started_at: iso(), reason: null,
      };
      json = fixture.equityStatus;
    } else if (p.endsWith('/safety/pause') && req.method() === 'POST') {
      const body = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      if (body.control === 'entries') fixture.entriesPaused = !!body.enabled;
      json = { ok: true };
    } else if (p.endsWith('/safety/limits') && req.method() === 'PUT') {
      const body = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      limitRequests.push(body);
      fixture.limits = { ...body };
      json = { ok: true };
    } else if (p.endsWith('/session/reset') && req.method() === 'POST') {
      const body = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      if (body.confirmation !== 'NUEVA SESION') {
        return route.fulfill({ status: 409, json: { detail: 'Confirmación de sesión incorrecta.' } });
      }
      fixture.entries = 0;
      fixture.sessionBaseline = fixture.account.walletBalance;
      json = { ok: true, session: sessionView() };
      journal('SESSION', 'warning', null, 'Nueva sesión iniciada',
        `Línea base ${fixture.account.walletBalance} USDT · jornada UTC 2026-12-24.`);
    } else if (p.endsWith('/simulation/reset') && req.method() === 'POST') {
      const body = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], 'qa4');
      if (body.confirmation !== 'REINICIAR SIMULACION') {
        return route.fulfill({ status: 409, json: { detail: 'Confirmación de reinicio incorrecta.' } });
      }
      resetSimCalls += 1;
      fixture = initialFixture();
      fixture.entries = 0;
      fixture.sessionBaseline = 1000;
      fixture.positions = [];
      fixture.simulation.open_orders = [];
      fixture.simulation.history = [];
      fixture.simulation.trades = [];
      fixture.account = {
        walletBalance: 1000, marginBalance: 1000, initialMargin: 0,
        unrealizedProfit: 0, availableBalance: 1000, marginRatio: null,
      };
      fixture.simulation.balance = '1000';
      fixture.simulation.equity = '1000';
      fixture.simulation.available = '1000';
      fixture.journal = [{
        id: 'j-reset', account: 'Simulación', category: 'SIMULATION', severity: 'warning', symbol: null,
        title: 'Cartera simulada reiniciada', detail: 'Saldo inicial 1000 USDT · comisión simulada 0.0005.',
        payload: {}, created_at: new Date().toISOString(),
      }];
      json = { ok: true, simulation: fixture.simulation, session: sessionView() };
    } else if (req.method() !== 'GET') {
      throw new Error(`Ruta inesperada: ${p}`);
    }
    return route.fulfill({ json });
  });

  const button = (name) => page.getByRole('button', { name, exact: true });
  const field = (name) => page.getByLabel(name, { exact: true });
  const closeNative = () => page.locator('dialog[open] button[aria-label="Cerrar diálogo"], dialog[open] button[aria-label="Cerrar sesión y controles"]').first().click();

  const report = async (label, fullPage = true) => {
    const overflow = await page.evaluate(() => [
      document.body.scrollWidth - innerWidth,
      ...Array.from(
        document.querySelectorAll(
          'dialog[open], [role="dialog"][aria-modal="true"], #ticket, [role=tablist], .terminal-layout, header, #levels, #orders, #positions, #simulation, #journal, .order-row, nav.terminal-jumps',
        ),
        (el) => el.scrollWidth - el.clientWidth,
      ),
    ]);
    assert(overflow.every((value) => value <= 1), `${label} ${width}px: ${overflow}`);
    if (process.env.QA_CAPTURES) {
      const hasDialog = await page.locator('[role="dialog"][aria-modal="true"], dialog[open]').count();
      if (!hasDialog) await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.screenshot({
        path: path.join(process.env.QA_CAPTURES, `${label}-${width}.png`),
        fullPage: !hasDialog && fullPage,
      });
    }
  };

  try {
    await page.goto('https://qa.invalid/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: js });

    await page.getByText(/Actualizado hace/).first().waitFor();
    await page.getByText('Sesión simulada').waitFor();
    await page.getByText('Límites de sesión sin alcanzar', { exact: true }).waitFor();
    fixture.limits.daily_loss = null;
    fixture.limits.daily_trades = null;
    push();
    await page.getByText('Sin límites de sesión', { exact: true }).waitFor();
    assert.equal(await page.getByText('Límites de sesión sin alcanzar', { exact: true }).count(), 0);
    fixture.limits.daily_loss = '15';
    fixture.limits.daily_trades = '5';
    fixture.entries = 5;
    push();
    await page.getByText('1 restricción(es) de sesión', { exact: true }).waitFor();
    fixture.entries = 1;
    push();
    await page.getByText('Límites de sesión sin alcanzar', { exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Simulador' }).waitFor();
    await page.getByRole('heading', { name: 'Diario de operaciones' }).waitFor();
    await page.getByText('Posiciones simuladas').waitFor();
    await page.getByText('Cartera virtual · sin órdenes reales').waitFor();
    await page.getByText('Sin confirmar').count().then((count) => assert.equal(count, 0));
    await page.locator('[data-sim-order-id="4"]').waitFor();
    await page.getByText('Recompra simulada ejecutada').waitFor();
    assert(await page.getByText(/Cobertura simulada/).count());
    await report('inicio');

    // Controles de sesión: frase obligatoria y pausa/reanudación.
    await button('Controles de sesión').click();
    await page.getByRole('dialog', { name: 'Sesión y controles' }).waitFor();
    await page.getByText('Variación de billetera de sesión', { exact: true }).waitFor();
    await page.getByText(/La variación de billetera no es el PnL realizado/).waitFor();
    assert(await button('Iniciar nueva sesión').isDisabled());
    assert(await field('Confirmar nueva sesión').isVisible());
    await report('sesion', false);
    if (width === 768) {
      await button('Pausar entradas').click();
      await page.getByText('Entradas pausadas. Las posiciones y protecciones existentes se conservan.').waitFor();
      await page.getByRole('button', { name: 'Reanudar entradas', exact: true }).waitFor();
      await button('Reanudar entradas').click();
      await page.getByText('Entradas reanudadas.').waitFor();
      await field('Confirmar nueva sesión').fill('NUEVA');
      assert(await button('Iniciar nueva sesión').isDisabled());
      await field('Confirmar nueva sesión').fill('NUEVA SESION');
      await button('Iniciar nueva sesión').click();
      await page.getByText(/Nueva sesión iniciada/).last().waitFor();
      assert.equal(fixture.entries, 0);
      await report('sesion-reset', false);
    }
    await button('Cerrar sesión y controles').click();
    await page.locator('dialog[open]').waitFor({ state: 'detached' });

    if (width === 1440) {
      // Límites avanzados en Emergencia.
      await button('Emergencia y límites').click();
      await page.locator('dialog[open] summary').click();
      assert.equal(await page.locator('dialog[open] input').count(), 9);
      assert.equal(await page.getByLabel('Pérdida máxima de patrimonio (USDT)').inputValue(), '');
      const reserve = page.locator('dialog[open] label').filter({ hasText: 'Reserva mínima de saldo (USDT)' }).locator('input');
      await reserve.fill('450');
      await button('Guardar límites').click();
      await page.waitForFunction(() => true);
      assert.equal(limitRequests.length, 1);
      assert.equal(limitRequests[0].balance_reserve, '450');
      assert.equal(limitRequests[0].daily_loss, '15');
      assert.equal(limitRequests[0].daily_trades, '5');
      await report('limites', false);
      fixture.limits.equity_loss = '20';
      fixture.equityStatus = {
        status: 'incomplete', baseline_equity: null, current_equity: null,
        loss: null, started_at: null, reason: 'Patrimonio sin verificar; entradas bloqueadas.',
      };
      push();
      await page.getByText('Patrimonio sin verificar; entradas bloqueadas.').waitFor();
      const baselineButton = button('Fijar base simulada de patrimonio');
      assert(await baselineButton.isDisabled());
      await field('Confirmar base de patrimonio').fill('INICIAR EQUITY');
      assert(await baselineButton.isEnabled());
      await baselineButton.click();
      await page.getByText('Patrimonio: verificado en cartera simulada.').waitFor();
      await page.getByText('Pérdida: 10 USDT / Límite: 20 USDT').waitFor();
      await closeNative();
      await page.locator('dialog[open]').waitFor({ state: 'detached' });

      // Entrada simulada desde la boleta en un símbolo libre.
      await page.locator('button[data-symbol="ETHUSDT"]').click();
      await page.waitForFunction(() => document.querySelector('[aria-label="Buscar símbolo"]')?.value === 'ETHUSDT');
      await page.waitForFunction(() => {
        const el = document.querySelector('[aria-label="Mercado seleccionado"] .text-base');
        return el && el.textContent && el.textContent !== '—';
      });
      await field('Apalancamiento').fill('10');
      await field('Gatillo de cobertura').fill('3200');
      await page.getByRole('button', { name: /Revisar LONG \/ Simulación/ }).waitFor();
      const review = page.getByRole('button', { name: /Revisar LONG \/ Simulación/ });
      await review.waitFor();
      await page.waitForFunction(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) => /Revisar LONG \/ Simulación/.test(b.textContent || ''));
        return btn && !btn.disabled;
      });
      await review.click();
      await button('Confirmar simulación').waitFor();
      await button('Confirmar simulación').click();
      await page.getByText(/Posición LONG abierta en la cartera virtual/).waitFor();
      await page.waitForFunction(() => document.querySelectorAll('[data-sim-order-id]').length >= 5);
      assert.equal(changeRequests.filter((item) => item.route === 'execute').length, 1);
      await page.getByText(/Entrada simulada abierta/).last().waitFor();
      await report('entrada-simulada');

      // Cierre simulado parcial desde Posiciones activas.
      await button('Revisar cierre 50% LONG ETHUSDT').click();
      await page.getByRole('dialog', { name: 'Cerrar ETHUSDT / LONG 50%' }).waitFor();
      await button('Preparar cierre simulado').click();
      await page.getByText(/Si cambia el precio o la posición/).waitFor();
      await report('cierre-simulado', false);
      await button('Confirmar cierre simulado LONG').click();
      await page.getByText(/Cierre simulado verificado para 1 posición/).waitFor();
      assert.equal(closeRequests, 1);
      const eth = fixture.positions.find((item) => item.symbol === 'ETHUSDT');
      assert(eth && eth.long.amount < 0.01 && eth.long.amount > 0);
      assert(fixture.simulation.trades.some((trade) => trade.symbol === 'ETHUSDT' && trade.reason === 'MANUAL'));
      await button('Volver').click();
      await page.locator('dialog[open]').waitFor({ state: 'detached' });
    }

    if (width === 390) {
      // Reiniciar cartera simulada exige frase.
      await button('Reiniciar cartera').click();
      const resetButton = button('Reiniciar cartera simulada');
      await resetButton.waitFor();
      assert(await resetButton.isDisabled());
      await field('Confirmar reinicio de simulación').fill('REINICIAR');
      assert(await resetButton.isDisabled());
      await field('Confirmar reinicio de simulación').fill('REINICIAR SIMULACION');
      await resetButton.click();
      await page.locator('dialog[open]').waitFor({ state: 'detached' });
      await page.getByText('Sin órdenes simuladas abiertas.').waitFor();
      await page.getByText('Sin operaciones cerradas en la cartera simulada.').waitFor();
      assert.equal(resetSimCalls, 1);
      assert.equal(fixture.positions.length, 0);
      await report('reiniciada');
    }

    if (width >= 768) {
      await page.evaluate(() => { document.getElementById('app').style.marginLeft = '16rem'; });
      const overflow = await page.evaluate(() =>
        Array.from(document.querySelectorAll('header, #ticket, .terminal-layout, [role=tablist], #levels, #orders, #positions, #simulation, #journal'),
          (el) => el.scrollWidth - el.clientWidth));
      assert(overflow.every((value) => value <= 1), `Con barra lateral ${width}: ${overflow}`);
      await page.evaluate(() => { document.getElementById('app').style.marginLeft = ''; });
    }
    assert.equal(errors.length, 0);
    console.log(`${width}px: OK. Cambios ${changeRequests.length}, cierres simulados ${closeRequests}, resets sim ${resetSimCalls}.`);
  } catch (err) {
    console.error(errors, await page.locator('body').innerText());
    throw err;
  } finally {
    clearInterval(timer);
    await page.close();
  }
}

async function main() {
  const js = await bundle();
  const dir = '.next/static/css';
  const css = fs.readdirSync(dir).filter((file) => file.endsWith('.css'))
    .map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n').replace(/@import "[^"]+";/g, '');
  assert(css.includes('.terminal-grid'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
  try {
    await Promise.all([1440, 768, 390].map((width) => run(browser, js, css, width)));
  } finally {
    await browser.close();
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
