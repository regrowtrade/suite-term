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
  const entry = Number(p.entry_price) > 0 ? Number(p.entry_price) : 102.5;
  const leverage = Number(p.leverage) > 0 ? Number(p.leverage) : 10;
  const trigger = Number(p.trigger_price) > 0 ? Number(p.trigger_price) : entry * 0.9;
  const levels = [{ tag: 'Entrada', qty: 10, price: entry, notional: entry * 10 }];
  if (p.auto_protect) {
    for (let index = 1; index <= p.num_recompras; index += 1) {
      const qty = index === 1 ? 2 : 4;
      const price = Number((entry * (1 - 0.03 * index)).toFixed(2));
      levels.push({ tag: `Recompra ${index}`, qty, price, notional: price * qty });
    }
  }
  const total = levels.reduce((sum, level) => sum + level.qty, 0);
  const notional = levels.reduce((sum, level) => sum + level.notional, 0);
  const avg = notional / total;
  const gross = notional + (p.auto_protect ? trigger * total : 0);
  return {
    ...p, mode: p.sizing_mode, valid: true, errors: [], balance: 1000, leverage,
    entry_price: entry, entry_qty: 10, entry_margin: entry * 10 / leverage,
    levels, total_qty: total, total_notional: notional, avg_price: avg,
    trigger_price: trigger, risk_usd_target: 10, risk_usd_effective: 9.8,
    entry_notional: entry * 10, total_margin: gross / leverage,
    clean_tp: { price: Number((entry * 1.15).toFixed(2)), pct: 15, risk_distance: 10 },
    summary: {
      gross: String(gross), margin: String(gross / leverage),
      initial_margin: String(entry * 10 / leverage), target: '10',
      risk: p.auto_protect ? '9.8' : null, over_target: false,
    },
  };
}

async function run(browser, js, css, width) {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load|net::ERR/.test(msg.text())) errors.push(msg.text());
  });

  const now = Date.now();
  const iso = (offset) => new Date(now - offset).toISOString();
  const symbol = 'SOLUSDT';
  const leg = {
    symbol, side: 'LONG', positionSide: 'LONG', amount: 12, entryPrice: 98.5, markPrice: 102,
    liquidationPrice: 80, unrealizedProfit: 42, leverage: 10, notional: 1224,
  };
  const protection = {
    confirmed: true, symbol, direction: 'LONG', risk_pct: 1, risk_usd: 10, dist_pct: 3,
    num_recompras: 1, entry_price: 100, entry_qty: 10, total_qty: 12, avg_price: 98.5,
    trigger_price: 90, entry_order_ids: [100], recompra_order_ids: [102], protection_order_id: 201,
    working_type: 'MARK_PRICE', rearm_pending: 0, clean_tp_enabled: 0, status: 'ACTIVE',
    created_at: iso(600000), updated_at: iso(1000),
    exit_strategy: {
      trailing: false, unload: false, phase: 'WAIT', initial_entry: 100, initial_trigger: 90,
      best: 100, remaining: null, target: null, break_even: null,
    },
  };
  const tp = {
    confirmed: true, symbol, side: 'LONG', take_profit: 3, order_id: 107,
    entry_price: 100, mode: 'manual', status: 'ACTIVE',
  };
  const state = {
    dry_run: false, fresh: true, profiles: { revision: 0, items: [] },
    pending_entries: [], working_entries: [],
    account: {
      walletBalance: 1000, marginBalance: 1042, initialMargin: 150,
      unrealizedProfit: 42, availableBalance: 850,
    },
    safety: {
      account: 'QA-local', context: 'qa3', actions: [],
      exposure: { gross: '1224', net: '1224', open: '10' },
      limits: { trade: null, aggregate: null, exposure: null, leverage: null, positions: null },
    },
    watchdog: { status: 'ok', latency_ms: 35 },
    config: { risk_pct: 1, dist_pct: 3, num_recompras: 2, working_type: 'MARK_PRICE' },
    radar_config: { enabled: false },
    active_counts: { positions: 1, protections: 1, hedges: 0, tp_monitors: 1 },
    positions: [{
      symbol, long: leg, short: null, unrealizedProfit: 42, markPrice: 102, leverage: 10,
      phase: 'PROTECTED', protection, hedge: null, tp, openOrdersCount: 3,
    }],
    notifications: [],
  };

  let socket = null;
  let timer = null;
  let price = 102.5;
  let tpRemoved = false;
  let failOrders = false;
  let ordersSequence = 0;
  const cancels = { tp: 0, protection: 0, hedge: 0 };
  const previews = [];
  const frame = () => ({
    ...state, as_of: Date.now(), sent_at: Math.max(now, Date.now()),
  });
  const push = () => { if (socket) socket.send(JSON.stringify({ type: 'state_snapshot', data: frame() })); };

  const orderItem = (id, overrides = {}) => ({
    kind: 'order', id, client_id: `c-${id}`, symbol, side: 'BUY', position_side: 'LONG',
    type: 'LIMIT', status: 'NEW', price: '100', trigger_price: null, quantity: '1',
    executed_qty: '0', average_price: '0', reduce_only: false, close_position: false,
    created_at: now - 5000, updated_at: now - 100, owner: 'own', role: 'rebuy', role_label: 'Recompra',
    ...overrides,
  });
  const algoItem = (id, overrides = {}) => ({
    kind: 'algo', id, client_id: `a-${id}`, symbol, side: 'SELL', position_side: 'SHORT',
    type: 'STOP_MARKET', status: 'NEW', price: null, trigger_price: '90', quantity: '12',
    executed_qty: '0', average_price: null, reduce_only: false, close_position: false,
    created_at: now - 8000, updated_at: now - 100, owner: 'own', role: 'coverage', role_label: 'Cobertura',
    ...overrides,
  });

  const solOrders = () => {
    const open_orders = [
      orderItem(107, {
        client_id: 'tp-107', side: 'SELL', position_side: 'LONG', type: 'LIMIT', status: 'NEW',
        price: '101.5', quantity: '12', executed_qty: '0', reduce_only: true, role: 'tp', role_label: 'Auto-TP',
      }),
      orderItem(900, {
        client_id: 'manual-sol', type: 'LIMIT', status: 'NEW', price: '95', quantity: '1',
        executed_qty: '0', owner: 'external', role: 'external', role_label: 'Externa',
      }),
    ];
    if (tpRemoved) open_orders.shift();
    return {
      symbol, dry_run: false, as_of: Date.now(),
      open_orders,
      open_algos: [algoItem(201)],
      history: [
        orderItem(110, {
          status: 'REJECTED', price: '94', quantity: '2', executed_qty: '0',
          updated_at: now - 120000, role_label: 'Recompra',
        }),
        orderItem(102, {
          status: 'FILLED', price: '97', quantity: '2', executed_qty: '2', average_price: '96',
          updated_at: now - 180000, role_label: 'Recompra',
        }),
        orderItem(109, {
          client_id: 'manual-old', status: 'CANCELED', price: '91', quantity: '1',
          executed_qty: '0', updated_at: now - 200000, owner: 'external', role: 'external', role_label: 'Externa',
        }),
      ],
      entries: [
        {
          client_id: 'c'.repeat(32), status: 'REJECTED', updated_at: iso(90000),
          order_id: null, order_status: null, executed_qty: null, quantity: null,
        },
        {
          client_id: 'd'.repeat(32), status: 'DONE', updated_at: iso(240000),
          order_id: 100, order_status: 'FILLED', executed_qty: '10', quantity: '10',
        },
      ],
    };
  };

  const ethOrders = () => ({
    symbol: 'ETHUSDT', dry_run: false, as_of: Date.now(),
    open_orders: [
      orderItem(101, {
        symbol: 'ETHUSDT', client_id: 'b'.repeat(32), status: 'PARTIALLY_FILLED',
        price: '3490', quantity: '2', executed_qty: '1', role: 'entry', role_label: 'Entrada',
      }),
      orderItem(901, {
        symbol: 'ETHUSDT', client_id: 'manual-eth', price: '3000', quantity: '1',
        executed_qty: '0', owner: 'external', role: 'external', role_label: 'Externa',
      }),
    ],
    open_algos: [], history: [],
    entries: [
      {
        client_id: 'b'.repeat(32), status: 'REVIEW', updated_at: iso(1000),
        order_id: 101, order_status: 'PARTIALLY_FILLED', executed_qty: '1', quantity: '2',
      },
      {
        client_id: 'e'.repeat(32), status: 'REJECTED', updated_at: iso(45000),
        order_id: null, order_status: null, executed_qty: null, quantity: null,
      },
    ],
  });

  const candles = Array.from({ length: 30 }, (_, index) => {
    const t = Math.floor(Date.now() / 1000 / 900) * 900 - (29 - index) * 900;
    return { time: t, open: 101, high: 103, low: 100, close: 102.5, volume: 100 };
  });

  await page.routeWebSocket('**/*', (ws) => {
    const url = ws.url();
    if (url === 'wss://qa.invalid/stream') {
      socket = ws;
      timer = setInterval(push, 2500);
      return;
    }
    const match = url.match(/^wss:\/\/fstream\.binance\.com\/market\/ws\/([a-z0-9]+)@kline_(15m|1m|5m|1h|4h)$/);
    assert(match, `WebSocket inesperado: ${url}`);
    const streamSymbol = match[1].toUpperCase();
    const streamInterval = match[2];
    const last = candles[candles.length - 1];
    ws.send(JSON.stringify({
      E: Date.now(), s: streamSymbol,
      k: { t: last.time * 1000, i: streamInterval, s: streamSymbol, o: '102', h: '103', l: '101', c: '102.6' },
    }));
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <html data-mode="dark" class="dark"><meta charset="utf-8"><body>
        <div class="text-xs px-4 py-1 text-muted">QA fase 3 / Datos ficticios · Red interceptada</div>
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
      const value = sym === 'SOLUSDT' ? price : sym === 'ETHUSDT' ? 3500 : 100;
      json = { symbol: sym, price: value, time: Date.now() };
    } else if (p.endsWith('/klines/SOLUSDT')) {
      json = { symbol, interval: '15m', candles };
    } else if (p.endsWith('/symbols')) {
      json = {
        symbols: ['ADAUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT']
          .map((item) => ({ symbol: item, tickSize: '0.01', stepSize: '0.1', minQty: '0.1', minNotional: '5' })),
      };
    } else if (p.endsWith('/market/quotes')) {
      const requested = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
      const prices = { SOLUSDT: price, BTCUSDT: 80100, ETHUSDT: 3500, BNBUSDT: 600, DOGEUSDT: 0.2, ADAUSDT: 0.7, XRPUSDT: 0.5 };
      const quotes = requested.filter((item) => item !== 'XRPUSDT' && prices[item] !== undefined)
        .map((item) => ({ symbol: item, price: prices[item], time: Date.now() }));
      json = { quotes, missing: requested.filter((item) => !quotes.some((q) => q.symbol === item)), as_of: Date.now() };
    } else if (p.includes('/orders/')) {
      const sym = p.split('/').at(-1);
      ordersSequence++;
      if (failOrders) return route.fulfill({ status: 503, json: { detail: 'Lectura de órdenes no disponible.' } });
      json = { ...(sym === 'ETHUSDT' ? ethOrders() : solOrders()), context: state.safety.context };
    } else if (p.endsWith('/entry/estimate') && req.method() === 'POST') {
      json = makeEstimate(req.postDataJSON());
    } else if (p.endsWith('/safety/preview') && req.method() === 'POST') {
      const target = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], state.safety.context);
      previews.push(target);
      const rowSymbol = target.scope === 'CANCEL' ? 'ETHUSDT' : target.symbol;
      json = {
        plan_id: 'qa-plan', expires_at: Date.now() + 30000, mode: 'HEDGE', target, phrase: 'CONFIRMAR',
        costs: {}, untouched: [], rows: [{
          symbol: rowSymbol, before: { LONG: { qty: '1' } }, close: {}, after: { LONG: '1' },
          cancel: target.scope === 'CANCEL' ? [101] : [], cleanup: [], external: ['901'],
          covered: null, trigger: null, tp: null, hedge: false,
        }],
      };
    } else if (p.endsWith('/tp/SOLUSDT') && req.method() === 'DELETE') {
      assert.equal(req.headers()['x-execution-context'], state.safety.context);
      cancels.tp++;
      tpRemoved = true;
      state.positions[0].tp = null;
      state.active_counts.tp_monitors = 0;
      json = { symbol, was_clean: false, message: 'Monitoreo TP detenido en SOLUSDT.' };
    } else if (p.endsWith('/protection/SOLUSDT') && req.method() === 'DELETE') {
      assert.equal(req.headers()['x-execution-context'], state.safety.context);
      cancels.protection++;
      json = { symbol, message: 'Protección detenida en SOLUSDT.' };
    } else if (p.endsWith('/hedge/SOLUSDT') && req.method() === 'DELETE') {
      assert.equal(req.headers()['x-execution-context'], state.safety.context);
      cancels.hedge++;
      json = { symbol, canceled: 1, failures: [], message: 'Desmonte abortado en SOLUSDT.' };
    } else if (req.method() !== 'GET') {
      throw new Error(`Ruta inesperada: ${p}`);
    }
    return route.fulfill({ json });
  });

  const button = (name) => page.getByRole('button', { name, exact: true });
  const field = (name) => page.getByLabel(name, { exact: true });
  const chartButton = () => button('Mostrar gráfico');
  const closeNativeDialog = () => page.locator('dialog[open] button[aria-label="Cerrar diálogo"]').click();

  const report = async (label, fullPage = true) => {
    const overflow = await page.evaluate(() => [
      document.body.scrollWidth - innerWidth,
      ...Array.from(
        document.querySelectorAll(
          'dialog[open], [role="dialog"][aria-modal="true"], #ticket, [role=tablist], .terminal-layout, header, #levels, #orders, #positions, .order-row, nav.terminal-jumps',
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

    // 1. Mercado, cotizaciones verificadas y aviso de datos ausentes.
    await page.getByText(/Actualizado hace/).first().waitFor();
    await page.getByText(/Verificado hace/).first().waitFor();
    assert(await page.getByText(/7 pares USDT/).count());
    const solQuote = page.locator('button[data-symbol="SOLUSDT"]');
    await solQuote.waitFor();
    assert.match(await solQuote.innerText(), /102[.,]5/);
    const xrpQuote = page.locator('button[data-symbol="XRPUSDT"]');
    assert.match(await xrpQuote.innerText(), /sin verificar/);
    assert.match(await xrpQuote.innerText(), /—/);
    await page.getByText('Órdenes abiertas confirmadas en Binance').waitFor();

    // 2. Órdenes: propias/externas, parcial, rechazo y registro pendiente.
    await page.getByText(/Propia · Entrada|Propia · Recompra|Propia · Auto-TP/).first().waitFor();
    assert.equal(await page.locator('[data-order-id="order-900"] button').count(), 0);
    assert.match(await page.locator('[data-order-id="order-900"]').innerText(), /Externa · no gestionada/);
    assert.match(await page.locator('[data-order-id="order-900"]').innerText(), /no la cancela/);
    assert.match(await page.locator('[data-order-id="order-107"]').innerText(), /Auto-TP/);
    assert(await page.locator('[data-order-id="order-107"]').getByRole('button', { name: 'Cancelar Auto-TP', exact: true }).count());
    assert(await page.locator('[data-order-id="algo-201"]').getByRole('button', { name: 'Cancelar protección', exact: true }).count());
    assert(await page.getByText(/Rechazada por Binance/).count());
    await page.getByText(/Sin órdenes abiertas/).count().then((count) => assert.equal(count, 0));
    await report('ordenes');

    // 3. Atajos: ayuda, pestañas, búsqueda y protección de diálogos.
    await page.keyboard.press('?');
    await page.getByRole('dialog', { name: 'Atajos de teclado' }).waitFor();
    assert(await page.getByText(/No envían órdenes/).count());
    await report('atajos', false);
    await button('Cerrar atajos').click();
    await page.locator('dialog[open]').waitFor({ state: 'detached' });

    await page.keyboard.press('p');
    await page.getByRole('tab', { name: 'Proteger', exact: true }).waitFor();
    assert.equal(await page.getByRole('tab', { name: 'Proteger', exact: true }).getAttribute('aria-selected'), 'true');
    await page.getByRole('heading', { name: /Proteger posición/ }).waitFor();
    await page.keyboard.press('e');
    assert.equal(await page.getByRole('tab', { name: 'Entrada', exact: true }).getAttribute('aria-selected'), 'true');

    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Buscar símbolo');
    await page.keyboard.type('NOPE');
    await page.keyboard.press('Enter');
    await page.getByText(/Par no disponible en el catálogo/).waitFor();
    await page.locator('button[data-symbol="SOLUSDT"]').click();

    await page.keyboard.press('/');
    await page.keyboard.type('ETH');
    const suggestion = page.locator('[aria-label="Sugerencias de símbolos"]').getByRole('button', { name: 'ETHUSDT', exact: true });
    await suggestion.waitFor();
    await suggestion.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Buscar símbolo"]')?.value === 'ETHUSDT');
    await page.getByText(/Órdenes abiertas confirmadas en Binance/).waitFor();
    await page.locator('[data-order-id="order-101"]').waitFor();
    await page.getByText('Revisión manual requerida').waitFor();
    assert.match(await page.locator('[data-order-id="order-101"]').innerText(), /Ejecución parcial/);
    assert.match(await page.locator('[data-order-id="order-101"]').innerText(), /Ejecutado 1 de 2/);
    const entryCancel = page.locator('[data-order-id="order-101"]').getByRole('button', { name: 'Revisar cancelación', exact: true });
    await entryCancel.click();
    await page.locator('dialog[open]').getByRole('heading', { name: 'Cancelar entradas propias' }).waitFor();
    await button('Preparar y verificar en Binance').click();
    await page.getByText('Cancelar órdenes propias: 101').waitFor();
    await page.getByText(/Se conservan órdenes externas: 901/).waitFor();
    assert.equal(previews.length, 1);
    assert.deepEqual(previews[0], { scope: 'CANCEL' });
    await report('cancelar-entrada', false);
    await closeNativeDialog();

    await page.locator('button[data-symbol="SOLUSDT"]').click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Buscar símbolo"]')?.value === 'SOLUSDT');
    await page.locator('[data-order-id="order-107"]').waitFor();

    // 4. Lectura fallida: nunca se muestra como cero ni permite cancelar.
    failOrders = true;
    await button('Actualizar órdenes').click();
    await page.getByText(/No se pudieron verificar las órdenes en Binance/).waitFor();
    await page.getByText(/Última lectura sin verificar/).first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Cancelar Auto-TP', exact: true }).count(), 0);
    assert.equal(await page.getByText(/^Sin órdenes abiertas/).count(), 0);
    failOrders = false;
    await button('Reintentar').click();
    await page.getByText(/Verificado hace/).first().waitFor();
    await page.locator('[data-order-id="order-107"]').waitFor();

    // Una confirmación abierta no debe sobrevivir a un cambio de cuenta/sesión.
    await page.locator('[data-order-id="order-107"]').getByRole('button', { name: 'Cancelar Auto-TP', exact: true }).click();
    await button('Sí, cancelar Auto-TP').waitFor();
    state.safety.context = 'qa3-new';
    push();
    await button('Sí, cancelar Auto-TP').waitFor({ state: 'detached' });
    assert.equal(cancels.tp, 0);

    // 5. Cancelar Auto-TP: un solo envío por doble clic y refresco verificado.
    const beforeOrders = ordersSequence;
    await page.locator('[data-order-id="order-107"]').getByRole('button', { name: 'Cancelar Auto-TP', exact: true }).click();
    await page.getByRole('dialog').getByRole('heading', { name: '¿Cancelar Auto-TP en SOLUSDT?' }).waitFor();
    await report('confirmar-tp', false);
    await page.keyboard.press('p');
    assert.equal(await page.getByRole('tab', { name: 'Entrada', exact: true }).getAttribute('aria-selected'), 'true');
    await button('Sí, cancelar Auto-TP').evaluate((el) => { el.click(); el.click(); });
    await page.getByText('Monitoreo TP detenido en SOLUSDT.').waitFor();
    await page.locator('[data-order-id="order-107"]').waitFor({ state: 'detached' });
    assert.equal(cancels.tp, 1);
    assert.equal(cancels.protection, 0);
    assert.equal(cancels.hedge, 0);
    assert(ordersSequence > beforeOrders);

    // 6. Gráfico: niveles propios confirmados en Binance frente a planificados.
    await page.waitForFunction(() => {
      const el = document.querySelector('[aria-label="Mercado seleccionado"] .text-base');
      return el && el.textContent && el.textContent !== '—';
    });
    await field('Apalancamiento').fill('10');
    await field('Gatillo de cobertura').fill('90');
    await page.locator('.chip[data-basis="planned"]').filter({ hasText: 'Plan · Entrada' }).first().waitFor();
    await page.getByRole('heading', { name: 'Órdenes y actividad' }).click();
    await chartButton().click();
    await page.getByText(/Velas: En vivo/).waitFor();
    await page.getByText(/Binance · Cobertura/).first().waitFor();
    await page.locator('.chip[data-basis="confirmed"]').first().waitFor();
    await page.locator('.chip[data-basis="planned"]').first().waitFor();
    const borderStyle = await page.locator('.chip[data-basis="planned"]').first().evaluate((el) => getComputedStyle(el).borderTopStyle);
    assert.equal(borderStyle, 'dashed');
    const confirmedStyle = await page.locator('.chip[data-basis="confirmed"]').first().evaluate((el) => getComputedStyle(el).borderTopStyle);
    assert.notEqual(confirmedStyle, 'dashed');
    await report('grafico');
    await button('Ocultar gráfico').click();

    if (width === 768) {
      const theme = page.getByRole('button', { name: 'Cambiar a modo claro' });
      if (await theme.count()) {
        await theme.click();
        await report('claro');
        await page.getByRole('button', { name: 'Cambiar a modo oscuro' }).click();
      }
    }

    // 7. Sin desbordamientos con barra lateral en escritorio/tableta.
    if (width >= 768) {
      await page.evaluate(() => { document.getElementById('app').style.marginLeft = '16rem'; });
      const overflow = await page.evaluate(() =>
        Array.from(document.querySelectorAll('header, #ticket, .terminal-layout, [role=tablist], #levels, #orders, #positions, .order-row'),
          (el) => el.scrollWidth - el.clientWidth));
      assert(overflow.every((value) => value <= 1), `Con barra lateral ${width}: ${overflow}`);
      await page.evaluate(() => { document.getElementById('app').style.marginLeft = ''; });
    }
    assert.equal(errors.length, 0);
    assert.equal(cancels.protection, 0);
    console.log(`${width}px: OK. Órdenes ${ordersSequence}, cancelaciones TP ${cancels.tp}, vistas previas ${previews.length}.`);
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

module.exports = { bundle };
if (require.main === module) main().catch((err) => { console.error(err); process.exitCode = 1; });
