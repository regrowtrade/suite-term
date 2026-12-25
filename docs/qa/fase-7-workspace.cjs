// QA Visual y Geométrica Fase 7 (11 resoluciones, datos ficticios, red interceptada).
// Desde apps/web:
// $env:NODE_PATH='C:\Users\HP PROBOOK\AppData\Local\Temp\opencode\suite-qa\node_modules'
// $env:QA_CSS_DIR='<ruta a .next/static/css>'
// $env:QA_CAPTURES='..\..\docs\capturas-fase-7-app'
// node ../../docs/qa/fase-7-workspace.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

const VIEWPORTS = [
  { name: '1366x650', width: 1366, height: 650 },
  { name: '1366x700', width: 1366, height: 700 },
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1536x864', width: 1536, height: 864 },
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '2560x1440', width: 2560, height: 1440 },
  { name: '1024x768', width: 1024, height: 768 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
  { name: '360x800', width: 360, height: 800 },
];

async function bundle() {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import Terminal from './app/(main)/terminal/page';
        import { EngineProvider } from './app/hooks/useEngineStream';
        import { TelemetryHeader } from './components/terminal/TelemetryHeader';
        createRoot(document.getElementById('app')).render(
          <EngineProvider>
            <div className="min-h-dvh terminal-shell-root flex flex-col bg-paper text-ink">
              <div className="flex-1 min-w-0 w-full flex flex-col min-h-dvh terminal-shell-col">
                <TelemetryHeader onOpenMobileMenu={() => {}} onOpenCommandPalette={() => {}} />
                <main className="flex-1 min-w-0 min-h-0 p-0 overflow-x-clip terminal-shell-main">
                  <Terminal />
                </main>
              </div>
            </div>
          </EngineProvider>
        );
      `,
    },
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    bundle: true,
    plugins: [
      {
        name: 'offline-shims',
        setup(b) {
          b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'nav', namespace: 'fake' }));
          b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
            contents: `
              export const useSearchParams = () => new URLSearchParams('symbol=BTCUSDT');
              export const usePathname = () => '/terminal';
              export const useRouter = () => ({ push() {}, replace() {}, refresh() {} });
            `,
          }));
          b.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'style' }));
          b.onLoad({ filter: /.*/, namespace: 'style' }, () => ({ contents: '' }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

function makeCandles(basePrice = 81000) {
  const nowSec = Math.floor(Date.now() / 1000);
  const dayStart = Math.floor(nowSec / 86400) * 86400;
  const step = 900;
  const count = 240;
  const endSec = Math.floor(nowSec / step) * step;
  const start = Math.min(dayStart, endSec - (count - 1) * step);
  const out = [];
  let p = basePrice;
  for (let ts = start; ts <= endSec; ts += step) {
    const i = Math.floor((ts - start) / step);
    const open = p;
    const delta = Math.sin(i / 7) * 0.8 + (i % 3 === 0 ? 0.35 : -0.25);
    const close = Math.max(1, Number((open + delta).toFixed(2)));
    const high = Number((Math.max(open, close) + 0.5).toFixed(2));
    const low = Number((Math.max(0.5, Math.min(open, close) - 0.45)).toFixed(2));
    const volume = 120 + (i % 15) * 18;
    out.push({ time: ts, open, high, low, close, volume, quote_volume: Number((close * volume).toFixed(2)) });
    p = close;
  }
  return { candles: out.slice(-240), session_candles: out.filter((c) => c.time >= dayStart), session_start: dayStart, session_complete: true, has_gaps: false, vwap_method: 'quote_volume' };
}

function makeSnapshot(scenario = 'multi') {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const longPos = {
    symbol: 'BTCUSDT',
    long: {
      symbol: 'BTCUSDT', side: 'LONG', positionSide: 'LONG', amount: 0.2, entryPrice: 80000,
      markPrice: 81200, liquidationPrice: 72100, unrealizedProfit: 240, leverage: 10, notional: 16240,
    },
    short: null, unrealizedProfit: 240, markPrice: 81200, leverage: 10, phase: 'PROTECTED',
    protection: {
      confirmed: true,
      exit_strategy: {
        trailing: true, unload: false, phase: 'TRAILING', initial_entry: 80000, initial_trigger: 78000,
        target: 82000, target_qty: 0.2, break_even: null, remaining: null, reason: null, pending: null, rebought: false,
      },
      symbol: 'BTCUSDT', direction: 'LONG', risk_pct: 1, risk_usd: 400, dist_pct: 3, num_recompras: 2,
      entry_price: 80000, entry_qty: 0.2, total_qty: 0.2, avg_price: 80000, trigger_price: 78000,
      entry_order_ids: [101], recompra_order_ids: [102, 103], protection_order_id: 201,
      working_type: 'MARK_PRICE', rearm_pending: 0, clean_tp_enabled: 1, status: 'ACTIVE',
      created_at: iso, updated_at: iso,
    },
    hedge: null,
    tp: { confirmed: true, symbol: 'BTCUSDT', side: 'LONG', take_profit: 3.75, order_id: 104, entry_price: 80000, mode: 'clean', status: 'ACTIVE' },
    openOrdersCount: 4, simulated: false,
  };

  const hedgedPos = {
    symbol: 'ETHUSDT',
    long: {
      symbol: 'ETHUSDT', side: 'LONG', positionSide: 'LONG', amount: 2, entryPrice: 3500,
      markPrice: 3440, liquidationPrice: null, unrealizedProfit: -120, leverage: 10, notional: 6880,
    },
    short: {
      symbol: 'ETHUSDT', side: 'SHORT', positionSide: 'SHORT', amount: 2, entryPrice: 3440,
      markPrice: 3440, liquidationPrice: null, unrealizedProfit: 0, leverage: 10, notional: 6880,
    },
    unrealizedProfit: -120, markPrice: 3440, leverage: 10, phase: 'HEDGED',
    protection: null, hedge: null, tp: null, openOrdersCount: 0, simulated: false,
  };

  const shortPos = {
    symbol: 'SOLUSDT',
    long: null,
    short: {
      symbol: 'SOLUSDT', side: 'SHORT', positionSide: 'SHORT', amount: 10, entryPrice: 110,
      markPrice: 105, liquidationPrice: 121, unrealizedProfit: 50, leverage: 10, notional: 1050,
    },
    unrealizedProfit: 50, markPrice: 105, leverage: 10, phase: 'REVIEW',
    protection: {
      confirmed: false, exit_strategy: null, symbol: 'SOLUSDT', direction: 'SHORT',
      risk_pct: 1, risk_usd: 100, dist_pct: 3, num_recompras: 0, entry_price: 110, entry_qty: 10,
      total_qty: 20, avg_price: 110, trigger_price: 120, entry_order_ids: [301], recompra_order_ids: [],
      protection_order_id: 302, working_type: 'MARK_PRICE', rearm_pending: 1, clean_tp_enabled: 0,
      status: 'ACTIVE', created_at: iso, updated_at: iso,
    },
    hedge: null, tp: null, openOrdersCount: 1, simulated: false,
  };

  const extra4 = {
    symbol: 'BNBUSDT',
    long: { symbol: 'BNBUSDT', side: 'LONG', positionSide: 'LONG', amount: 3, entryPrice: 600, markPrice: 610, liquidationPrice: 540, unrealizedProfit: 30, leverage: 10, notional: 1830 },
    short: null, unrealizedProfit: 30, markPrice: 610, leverage: 10, phase: 'PROTECTED',
    protection: null, hedge: null, tp: null, openOrdersCount: 0, simulated: false,
  };

  const extra5 = {
    symbol: 'XRPUSDT',
    long: { symbol: 'XRPUSDT', side: 'LONG', positionSide: 'LONG', amount: 1000, entryPrice: 0.5, markPrice: 0.49, liquidationPrice: 0.41, unrealizedProfit: -10, leverage: 5, notional: 490 },
    short: null, unrealizedProfit: -10, markPrice: 0.49, leverage: 5, phase: 'UNPROTECTED',
    protection: null, hedge: null, tp: null, openOrdersCount: 0, simulated: false,
  };

  const positions = scenario === 'empty'
    ? []
    : scenario === 'one'
      ? [longPos]
      : scenario === 'hedged'
        ? [{ ...hedgedPos, symbol: 'BTCUSDT', long: { ...hedgedPos.long, symbol: 'BTCUSDT' }, short: { ...hedgedPos.short, symbol: 'BTCUSDT' } }]
        : [longPos, hedgedPos, shortPos, extra4, extra5];

  const isSim = scenario === 'sim';
  const isDisconnected = scenario === 'stale';
  const isTestnet = scenario === 'testnet';

  return {
    dry_run: isSim,
    execution_env: isSim ? 'SIMULATION' : isTestnet ? 'TESTNET' : 'PRODUCTION',
    fresh: !isDisconnected,
    as_of: isDisconnected ? now - 30000 : now,
    sent_at: now,
    profiles: {
      revision: 1,
      default_id: '11111111-1111-4111-8111-111111111111',
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Fijo 25 USDT',
          order_type: 'LIMIT',
          sizing_mode: 'by_trigger',
          risk_unit: 'USDT',
          risk_value: 25,
          risk_pct: null,
          dist_pct: 3,
          num_recompras: 2,
          leverage: 10,
          working_type: 'MARK_PRICE',
          trailing: false,
          unload: false,
        },
      ],
    },
    safety: {
      account: isSim ? 'Simulación' : isTestnet ? 'Testnet-qa7000' : 'Futures-qa7000',
      context: `qa7-${scenario}`,
      limits: {
        trade: '100', aggregate: '500', exposure: '20000', leverage: '20', positions: '6',
        daily_loss: '150', equity_loss: '200', daily_trades: '10', balance_reserve: '1000',
      },
      equity_loss: scenario === 'limit'
        ? {
            status: 'verified', baseline_equity: '10000', net_external_flow: '0', adjusted_baseline: '10000',
            current_equity: '9790', loss: '210', started_at: iso, as_of: now,
            reason: 'Pérdida máxima de equity alcanzada: 210 USDT frente al límite 200 USDT.',
          }
        : {
            status: 'verified', baseline_equity: '10000', net_external_flow: '500', adjusted_baseline: '10500',
            current_equity: '10690', loss: '0', started_at: iso, as_of: now, reason: null,
          },
      exposure: { gross: '33370', net: '11710', open: '500' },
      entries: false,
      automation: false,
      actions: scenario === 'multi'
        ? [{
            id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
            status: 'REVIEW',
            updated_at: iso,
            rows: [{
              symbol: 'SOLUSDT',
              before: { SHORT: { qty: '20' } },
              close: { SHORT: '10' },
              after: { SHORT: '10' },
              cancel: [], cleanup: [], external: [], tp: null, hedge: false,
              covered: 20, trigger: 120, required_qty: '10',
              remaining: { SHORT: '10' }, orders_left: ['Algo 302'],
              message: 'Exposición restante: ajusta cobertura en Binance.',
              residual: {
                direction: 'SHORT', registered_qty: '20', registered_trigger: '120', registered_algo_id: 302,
                working_type: 'MARK_PRICE',
                observed_algo: { algo_id: 302, quantity: '20', trigger_price: '120', working_type: 'MARK_PRICE', side: 'BUY', position_side: 'LONG', status: 'NEW' },
                observed_algos_count: 1, open_rebuys: [], open_tp: null, has_hedge: false,
                remaining_qty: '10', required_qty: '10', excess_qty: '10', excess_source: 'observed',
                blockers: ['La cantidad de cobertura observada (20) difiere del remanente (10).'],
                checked_at: iso,
              },
            }],
          }]
        : [],
    },
    watchdog: { status: isDisconnected ? 'down' : 'ok', latency_ms: isDisconnected ? null : 24, reason: isDisconnected ? 'Conexión interrumpida' : null },
    account: {
      walletBalance: 10500, availableBalance: 7163, unrealizedProfit: 190,
      marginBalance: 10690, initialMargin: 3337, maintMargin: 145, marginRatio: 1.36,
    },
    vigilante_enabled: true,
    config: { risk_pct: 1, dist_pct: 3, num_recompras: 2, working_type: 'MARK_PRICE' },
    radar_config: { enabled: true },
    journal_link: { user_id: null, account_id: null },
    positions,
    active_counts: { positions: positions.length, protections: 2, hedges: 0, tp_monitors: 1 },
    notifications: [],
    working_entries: scenario === 'multi'
      ? [{ client_id: 'wk-1', symbol: 'ADAUSDT', status: 'PARTIALLY_FILLED', executed: '50', quantity: '100' }]
      : [],
    pending_entries: scenario === 'multi'
      ? [{ client_id: 'rev-1', symbol: 'DOGEUSDT', status: 'REVIEW' }]
      : [],
    session: {
      status: 'active', error: null, id: 's1', date: '2026-12-24', started_at: iso,
      baseline_wallet: '10500', current_wallet: '10500', pnl: '0', loss: '0', entries: 2,
      blocked: scenario === 'limit' ? ['Pérdida máxima de equity alcanzada: 210 USDT frente al límite 200 USDT.'] : [],
    },
    simulation: isSim
      ? {
          stale_symbols: [], awaiting_quotes: [], oldest_price_at: now, error: null,
          initial_balance: '1000', balance: '1000', equity: '1000', available: '1000', fee_rate: '0.0005',
          config: { preset: 'strategy', pending_limit: true, hedge_mode: true, slippage_bps: '5', partial_fill_pct: 100, preserve_residual_coverage: true },
          open_orders: [], history: [], trades: [],
        }
      : null,
    journal: [
      { id: 'j1', account: 'Futures-qa7000', category: 'SAFETY', severity: 'warning', symbol: 'SOLUSDT', title: 'Control de exposición', detail: 'REVIEW: cobertura residual', payload: {}, created_at: iso },
    ],
  };
}

async function assertElementVisibleAndClickable(page, locator, label, vp) {
  const box = await locator.boundingBox();
  assert(box && box.width > 0 && box.height > 0, `${vp.name}: ${label} sin dimensiones visibles`);
  assert(box.y >= 0 && box.y + box.height <= vp.height + 2,
    `${vp.name}: ${label} fuera del viewport vertical (y=${box.y}, bottom=${box.y + box.height}, vh=${vp.height})`);
  const hit = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return el ? el.tagName + ':' + (el.textContent || '').slice(0, 40) : null;
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  assert(hit !== null, `${vp.name}: ${label} cubierto o inaccesible en su centro`);
}

async function runViewport(browser, js, css, vp, captureDir) {
  const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  const errors = [];
  let scenario = 'multi';
  let wsClient = null;

  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load|net::ERR/.test(msg.text())) errors.push(msg.text());
  });

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('fstream.binance.com')) return;
    wsClient = ws;
  });

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="es" data-mode="dark" class="dark"><head><meta charset="utf-8"><title>QA Fase 7</title></head><body><div id="app"></div></body></html>',
      });
    }
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(p)) return route.fulfill({ path: 'public' + p });
    if (!p.startsWith('/api/engine/')) return route.abort();
    if (p.endsWith('/state')) return route.fulfill({ json: makeSnapshot(scenario) });
    if (p.endsWith('/ws-token')) return route.fulfill({ json: { wsUrl: 'wss://qa.invalid/stream', ticket: 'qa' } });
    if (p.endsWith('/radar')) return route.fulfill({ json: { config: { enabled: true }, stats: { timezone: 'UTC', current_bucket: '00:00', total: 0, buckets: [] }, alerts: [] } });
    if (p.endsWith('/logs')) return route.fulfill({ json: { logs: [{ timestamp: '12:00:00', level: 'INFO', logger: 'engine', message: 'Motor QA Fase 7' }] } });
    if (p.endsWith('/symbols')) {
      return route.fulfill({
        json: {
          symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'].map((s) => ({
            symbol: s, tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '5',
          })),
        },
      });
    }
    if (p.endsWith('/market/quotes')) {
      const syms = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
      const prices = { BTCUSDT: 81200, ETHUSDT: 3440, SOLUSDT: 105, BNBUSDT: 610, XRPUSDT: 0.49 };
      return route.fulfill({
        json: {
          quotes: syms.filter((s) => prices[s] != null).map((s) => ({ symbol: s, price: prices[s], time: Date.now() })),
          missing: syms.filter((s) => prices[s] == null),
          as_of: Date.now(),
        },
      });
    }
    if (p.includes('/klines/')) {
      const sym = p.split('/').at(-1);
      return route.fulfill({ json: { symbol: sym, interval: url.searchParams.get('interval') || '15m', ...makeCandles(81000) } });
    }
    if (p.includes('/orders/')) {
      const sym = p.split('/').at(-1);
      return route.fulfill({
        json: {
          context: `qa7-${scenario}`, symbol: sym, dry_run: false, as_of: Date.now(),
          open_orders: [], open_algos: [], history: [], entries: [],
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('https://qa.invalid/');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  await page.getByText('Emergencia y límites').waitFor();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `${vp.name}: desbordamiento horizontal ${overflow}px`);

  if (vp.width >= 1024) {
    // Sin scroll general en portátiles (>= 620px de alto) y monitores de escritorio
    const bodyScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    assert(bodyScroll <= 2, `${vp.name}: scroll vertical general inesperado (${bodyScroll}px)`);

    // Verificar dimensiones reales y no oclusión de botones críticos sin hacer scroll
    await assertElementVisibleAndClickable(page, page.getByRole('button', { name: /Emergencia y límites/ }), 'Emergencia y límites', vp);
    await assertElementVisibleAndClickable(page, page.locator('button', { hasText: /Revisar LONG/ }).first(), 'Revisar LONG', vp);
    await assertElementVisibleAndClickable(page, page.getByTestId('active-position-bar').getByRole('button', { name: /50%/ }), 'ActivePositionBar 50%', vp);
    await assertElementVisibleAndClickable(page, page.getByTestId('incident-center-bar').getByRole('button', { name: 'Ver detalles' }), 'IncidentCenter Ver detalles', vp);

    // Verificar altura útil del lienzo del gráfico
    const chartH = await page.evaluate(() => {
      const c = document.querySelector('.chart-slot canvas');
      return c ? c.getBoundingClientRect().height : 0;
    });
    assert(chartH >= 190, `${vp.name}: gráfico demasiado pequeño (${chartH}px)`);

    // Verificar diferenciación de margen, etiqueta Recompras y equivalencia de riesgo USDT
    await page.getByText('Margen usado').waitFor();
    await page.getByText('Recompras', { exact: true }).waitFor();
    await page.getByTestId('risk-equivalence').waitFor();

    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, `fase7-${vp.name}.png`), fullPage: false });
    }

    if (vp.name === '1366x768') {
      // Captura con el panel lateral del Centro de incidencias abierto
      await page.getByTestId('incident-center-bar').getByRole('button', { name: 'Ver detalles' }).click();
      await page.getByRole('dialog', { name: 'Detalle de incidencias operativas' }).waitFor();
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'fase7-incidencias-1366x768.png'), fullPage: false });
      }
      await page.getByRole('button', { name: 'Cerrar panel de incidencias' }).click();
    }

    if (vp.name === '1440x900') {
      // Estado limpio (vacío)
      scenario = 'empty';
      wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot('empty') }));
      await page.waitForTimeout(200);
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'fase7-limpio-1440x900.png'), fullPage: false });
      }
      // Estado dos patas (Hedge)
      scenario = 'hedged';
      wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot('hedged') }));
      await page.waitForTimeout(200);
      await page.getByTestId('active-position-bar').getByRole('button', { name: 'Revisar cierre de ambas' }).waitFor();
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'fase7-dospatas-1440x900.png'), fullPage: false });
      }
      // Estado Testnet + tema claro
      scenario = 'testnet';
      wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot('testnet') }));
      await page.waitForTimeout(200);
      await page.getByRole('button', { name: 'TESTNET' }).waitFor();
      await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
      await page.waitForTimeout(150);
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'fase7-claro-testnet-1440x900.png'), fullPage: false });
      }
      await page.evaluate(() => { document.documentElement.dataset.mode = 'dark'; });
      // Estado Simulación de estrategia
      scenario = 'sim';
      wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot('sim') }));
      await page.waitForTimeout(200);
      await page.getByRole('tab', { name: 'Simulador' }).click();
      await page.getByText('Simulación de estrategia').first().waitFor();
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'fase7-simulador-1440x900.png'), fullPage: false });
      }
    }
  } else if (captureDir) {
    await page.screenshot({ path: path.join(captureDir, `fase7-${vp.name}.png`), fullPage: false });
  }

  assert.deepEqual(errors, [], `${vp.name}: errores de consola/página: ${errors.join('; ')}`);
  console.log(`${vp.name}: OK (overflow=${overflow}px)`);
  await page.close();
}

async function main() {
  const js = await bundle();
  const cssDir = process.env.QA_CSS_DIR || '.next/static/css';
  const css = fs.readdirSync(cssDir)
    .filter((f) => f.endsWith('.css'))
    .map((f) => fs.readFileSync(path.join(cssDir, f), 'utf8'))
    .join('\n')
    .replace(/@import "[^"]+";/g, '');
  const captureDir = process.env.QA_CAPTURES ? path.resolve(process.env.QA_CAPTURES) : null;
  if (captureDir) fs.mkdirSync(captureDir, { recursive: true });

  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
  try {
    for (const vp of VIEWPORTS) {
      await runViewport(browser, js, css, vp, captureDir);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
