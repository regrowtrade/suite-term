// Desde apps/web, tras generar CSS compilado (build aislado sin .env):
// $env:NODE_PATH='C:\Users\HP PROBOOK\AppData\Local\Temp\opencode\suite-qa\node_modules'
// $env:QA_CSS_DIR='<ruta a .next/static/css>'
// $env:QA_CAPTURES='../../docs/capturas-fase-6-app'
// node ../../docs/qa/fase-6-workspace.cjs
//
// Monta la aplicación React real (TerminalPage + TelemetryHeader + EngineProvider) con red
// interceptada y datos ficticios. Nunca conecta a Binance, Neon ni cuentas reales.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

const VIEWPORTS = [
  { name: '1366x650', width: 1366, height: 650 },
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1440x900', width: 1440, height: 900 },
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

function makeCandles(basePrice = 100) {
  const start = Math.floor(Date.now() / 1000) - 240 * 900;
  const out = [];
  let p = basePrice;
  for (let i = 0; i < 240; i += 1) {
    const open = p;
    const delta = Math.sin(i / 7) * 0.8 + (i % 3 === 0 ? 0.35 : -0.25);
    const close = Math.max(1, Number((open + delta).toFixed(2)));
    const high = Number((Math.max(open, close) + 0.5).toFixed(2));
    const low = Number((Math.max(0.5, Math.min(open, close) - 0.45)).toFixed(2));
    out.push({ time: start + i * 900, open, high, low, close, volume: 120 + (i % 15) * 18 });
    p = close;
  }
  return out;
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

  const positions = scenario === 'empty' ? [] : [longPos, hedgedPos, shortPos, extra4, extra5];
  const isSim = scenario === 'sim';
  const isDisconnected = scenario === 'stale';

  return {
    dry_run: isSim,
    fresh: !isDisconnected,
    as_of: isDisconnected ? now - 30000 : now,
    sent_at: now,
    display_reads: {
      quotes: { loads: 2, hits: 12, joined: 4, failures: 0, pending: 0 },
      orders: { loads: 1, hits: 5, joined: 2, failures: 0, pending: 0 },
    },
    profiles: {
      revision: 1,
      default_id: '11111111-1111-4111-8111-111111111111',
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Swing 1%',
          order_type: 'LIMIT',
          sizing_mode: 'by_trigger',
          risk_pct: 1,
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
      account: isSim ? 'Simulación' : 'Futures-qa6f00',
      context: `qa6f-${scenario}`,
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
    watchdog: { status: isDisconnected ? 'down' : 'ok', latency_ms: isDisconnected ? null : 28, reason: isDisconnected ? 'Conexión interrumpida' : null },
    account: {
      walletBalance: 10500, availableBalance: 7163, unrealizedProfit: 190,
      marginBalance: 10690, initialMargin: 3337, marginRatio: 3.1,
    },
    vigilante_enabled: true,
    config: { risk_pct: 1, dist_pct: 3, num_recompras: 2, working_type: 'MARK_PRICE' },
    radar_config: { enabled: true },
    journal_link: { user_id: null, account_id: null },
    positions,
    active_counts: { positions: positions.length, protections: 2, hedges: 0, tp_monitors: 1 },
    notifications: [
      { id: 'n1', category: 'ENTRY', severity: 'info', symbol: 'BTCUSDT', title: 'Entrada parcial', message: 'Ejecutado 0.1 de 0.2', payload: {}, is_read: false, created_at: iso },
    ],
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
          config: { pending_limit: true, hedge_mode: true, slippage_bps: '5', partial_fill_pct: 50, preserve_residual_coverage: true },
          open_orders: [], history: [], trades: [],
        }
      : null,
    journal: [
      { id: 'j1', account: 'Futures-qa6f00', category: 'SAFETY', severity: 'warning', symbol: 'SOLUSDT', title: 'Control de exposición', detail: 'REVIEW: cobertura residual', payload: {}, created_at: iso },
    ],
  };
}

async function runViewport(browser, js, css, vp, captureDir) {
  const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  const errors = [];
  const apiHits = { quotes: 0, orders: 0 };
  let scenario = 'multi';
  let wsClient = null;

  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load|net::ERR/.test(msg.text())) errors.push(msg.text());
  });

  await page.routeWebSocket('**/*', (ws) => {
    if (ws.url().includes('fstream.binance.com')) {
      // Simular stream de velas sin red externa
      return;
    }
    wsClient = ws;
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="es" data-mode="dark" class="dark"><head><meta charset="utf-8"><title>QA Fase 6 App</title></head><body><div id="app"></div></body></html>',
      });
    }
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(p)) return route.fulfill({ path: 'public' + p });
    if (!p.startsWith('/api/engine/')) return route.abort();

    if (p.endsWith('/state')) return route.fulfill({ json: makeSnapshot(scenario) });
    if (p.endsWith('/ws-token')) return route.fulfill({ json: { wsUrl: 'wss://qa.invalid/stream', ticket: 'qa' } });
    if (p.endsWith('/radar')) {
      return route.fulfill({
        json: {
          config: { enabled: true },
          stats: { timezone: 'UTC', current_bucket: '00:00', total: 1, buckets: [] },
          alerts: [{ id: 'a1', symbol: 'BTCUSDT', alert_type: 'VOL_SPIKE', var_30m: 3.4, var_2m: 1.1, quote_volume: 95000000, price: 81200, vet_bucket: '00:00', created_at: new Date().toISOString() }],
        },
      });
    }
    if (p.endsWith('/logs')) return route.fulfill({ json: { logs: [{ timestamp: '12:00:00', level: 'INFO', logger: 'engine', message: 'Motor QA listo' }] } });
    if (p.endsWith('/symbols')) {
      return route.fulfill({
        json: {
          symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT']
            .map((s) => ({ symbol: s, tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '5' })),
        },
      });
    }
    if (p.endsWith('/market/quotes')) {
      apiHits.quotes += 1;
      const syms = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
      const prices = { BTCUSDT: 81200, ETHUSDT: 3440, SOLUSDT: 105, BNBUSDT: 610, XRPUSDT: 0.49, DOGEUSDT: 0.2, ADAUSDT: 0.7 };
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
      return route.fulfill({ json: { symbol: sym, interval: url.searchParams.get('interval') || '15m', candles: makeCandles(sym === 'BTCUSDT' ? 81000 : 100) } });
    }
    if (p.includes('/orders/')) {
      apiHits.orders += 1;
      const sym = p.split('/').at(-1);
      return route.fulfill({
        json: {
          context: `qa6f-${scenario}`,
          symbol: sym,
          dry_run: false,
          as_of: Date.now(),
          open_orders: [
            { id: 104, kind: 'order', symbol: sym, client_id: 'tp1', side: 'SELL', position_side: 'LONG', type: 'LIMIT', status: 'NEW', price: '83000', trigger_price: null, quantity: '0.2', executed_qty: '0', average_price: null, reduce_only: true, close_position: false, created_at: Date.now() - 5000, updated_at: Date.now() - 1000, owner: 'own', role: 'tp', role_label: 'Auto-TP' },
            { id: 999, kind: 'order', symbol: sym, client_id: 'ext1', side: 'BUY', position_side: 'LONG', type: 'LIMIT', status: 'NEW', price: '77500', trigger_price: null, quantity: '0.1', executed_qty: '0', average_price: null, reduce_only: false, close_position: false, created_at: Date.now() - 5000, updated_at: Date.now() - 1000, owner: 'external', role: 'external', role_label: 'Externa' },
          ],
          open_algos: [
            { id: 201, kind: 'algo', symbol: sym, client_id: 'cov1', side: 'SELL', position_side: 'SHORT', type: 'STOP_MARKET', status: 'NEW', price: null, trigger_price: '78000', quantity: '0.2', executed_qty: '0', average_price: null, reduce_only: false, close_position: false, created_at: Date.now() - 5000, updated_at: Date.now() - 1000, owner: 'own', role: 'coverage', role_label: 'Cobertura' },
          ],
          history: [],
          entries: [],
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  const t0 = Date.now();
  await page.goto('https://qa.invalid/');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  await page.getByText('Emergencia y límites').waitFor();
  const mountMs = Date.now() - t0;

  // Verificar ausencia de overflow horizontal
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `${vp.name}: desbordamiento horizontal ${overflow}px`);

  // En desktop (>= 1024px):
  // - Monitores altos (>= 820px de alto): layout contenido en 100dvh sin scroll vertical general.
  // - Laptops compactos (< 820px de alto, ej. 1366x650): scroll vertical fluido estilo Binance Futures
  //   con CTA de boleta sticky 100% visible y lienzo del gráfico generoso (>= 300px).
  if (vp.width >= 1024) {
    if (vp.height >= 820) {
      const bodyScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
      assert(bodyScroll <= 2, `${vp.name}: scroll vertical general inesperado (${bodyScroll}px)`);
    }

    // Verificar en todo escritorio que Emergencia es visible y el gráfico respira;
    // en viewports >= 820px de alto (o en estado limpio de laptop sin múltiples banners), Revisar LONG es visible en scrollY=0.
    const layoutMetrics = await page.evaluate(() => {
      const cta = Array.from(document.querySelectorAll('button')).find((b) => /Revisar LONG/.test(b.textContent || ''));
      const emerg = Array.from(document.querySelectorAll('button')).find((b) => /Emergencia y límites/.test(b.textContent || ''));
      const chartCanvas = document.querySelector('.chart-slot canvas');
      const ctaRect = cta ? cta.getBoundingClientRect() : null;
      const emergRect = emerg ? emerg.getBoundingClientRect() : null;
      const chartRect = chartCanvas ? chartCanvas.getBoundingClientRect() : null;
      return {
        innerHeight: window.innerHeight,
        ctaBottom: ctaRect ? ctaRect.bottom : null,
        ctaTop: ctaRect ? ctaRect.top : null,
        emergBottom: emergRect ? emergRect.bottom : null,
        chartHeight: chartRect ? chartRect.height : 0,
      };
    });
    assert(layoutMetrics.emergBottom !== null && layoutMetrics.emergBottom <= layoutMetrics.innerHeight,
      `${vp.name}: botón Emergencia y límites fuera de vista`);
    assert(layoutMetrics.chartHeight >= 250,
      `${vp.name}: gráfico demasiado aplastado (${layoutMetrics.chartHeight}px)`);
    if (vp.height >= 820) {
      assert(layoutMetrics.ctaBottom !== null && layoutMetrics.ctaBottom <= layoutMetrics.innerHeight + 2,
        `${vp.name}: CTA Revisar LONG recortado (bottom=${layoutMetrics.ctaBottom}, vh=${layoutMetrics.innerHeight})`);
    } else {
      // En laptop compacto con múltiples alertas, verificar que el scroll natural alcanza el CTA y el dock
      const ctaBtn = page.locator('button', { hasText: /Revisar LONG/ }).first();
      await ctaBtn.scrollIntoViewIfNeeded();
      const afterScroll = await ctaBtn.boundingClientRect?.() ?? await ctaBtn.boundingBox();
      assert(afterScroll && afterScroll.y + afterScroll.height <= vp.height + 2,
        `${vp.name}: CTA Revisar LONG inalcanzable incluso tras scroll`);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    }

    // Captura principal de la aplicación implementada
    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, `app-${vp.name}.png`), fullPage: false });
    }

    if (vp.name === '1366x650') {
      // Simular estado limpio (vacío, sin alertas) para verificar que la vista laptop respira como Binance/Finandy
      // y que el botón Revisar LONG queda 100% visible sin hacer scroll!
      scenario = 'empty';
      wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot('empty') }));
      await page.waitForTimeout(250);
      const cleanMetrics = await page.evaluate(() => {
        const c = document.querySelector('.chart-slot canvas');
        const cta = Array.from(document.querySelectorAll('button')).find((b) => /Revisar LONG/.test(b.textContent || ''));
        return {
          chartHeight: c ? c.getBoundingClientRect().height : 0,
          ctaBottom: cta ? cta.getBoundingClientRect().bottom : 9999,
          vh: window.innerHeight,
        };
      });
      assert(cleanMetrics.chartHeight >= 310, `1366x650 limpio: altura de gráfico insuficiente (${cleanMetrics.chartHeight}px)`);
      assert(cleanMetrics.ctaBottom <= cleanMetrics.vh + 2,
        `1366x650 limpio: CTA Revisar LONG recortado en scrollY=0 (bottom=${cleanMetrics.ctaBottom}, vh=${cleanMetrics.vh})`);
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'app-1366x650-limpio.png'), fullPage: false });
      }
      scenario = 'multi';
      wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot('multi') }));
      await page.waitForTimeout(150);
    }

    if (vp.name === '1440x900') {
      // Verificar que el gráfico no se recrea durante 2.2s de tick de reloj
      const canvasBefore = await page.evaluate(() => {
        const c = document.querySelector('.chart-slot canvas');
        if (c) c.dataset.qaIdentity = 'kept';
        return !!c;
      });
      await page.waitForTimeout(2200);
      const canvasPreserved = await page.evaluate(() => {
        const c = document.querySelector('.chart-slot canvas');
        return c ? c.dataset.qaIdentity === 'kept' : false;
      });
      assert.equal(canvasBefore && canvasPreserved, true, 'El canvas del gráfico se recreó durante el tick de reloj');

      // Verificar desplegable rápido de par estilo Binance (BTCUSDT Perp ▾)
      await page.getByRole('button', { name: 'Cambiar par de futuros' }).click();
      await page.getByRole('dialog', { name: 'Selector rápido de mercados' }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog', { name: 'Selector rápido de mercados' }).waitFor({ state: 'detached' });

      // Activar modo Watchlist (Finandy 3 columnas) y verificar divisor de teclado
      await page.getByRole('button', { name: 'Watchlist', exact: true }).first().click();
      await page.waitForTimeout(150);
      const splitter = page.getByRole('separator', { name: 'Redimensionar lista de mercado' });
      const beforeVal = Number(await splitter.getAttribute('aria-valuenow'));
      await splitter.focus();
      await page.keyboard.press('ArrowRight');
      const afterVal = Number(await splitter.getAttribute('aria-valuenow'));
      assert(afterVal > beforeVal, 'El divisor de teclado no redimensionó la columna izquierda');
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'app-watchlist-1440x900.png'), fullPage: false });
      }
      await page.keyboard.press('Home');
      assert.equal(Number(await page.getByRole('separator', { name: 'Redimensionar boleta de entrada' }).getAttribute('aria-valuenow')), 356);

      // Verificar orden externa en pestaña Abiertas (sin botón cancelar)
      await page.getByRole('tab', { name: /Abiertas/ }).click();
      await page.getByText('Externa · no gestionada').first().waitFor();

      // Verificar pestaña Condicionales y Actividad
      await page.getByRole('tab', { name: /Condicionales/ }).click();
      await page.getByText('Algo #201').waitFor();
      await page.getByRole('tab', { name: 'Actividad' }).click();
      await page.getByText('Actividad del motor').waitFor();
      await page.getByRole('tab', { name: /Posiciones/ }).click();

      // Verificar tema claro (Papel) y captura
      await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
      await page.waitForTimeout(150);
      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'app-claro-1440x900.png'), fullPage: false });
      }
      await page.evaluate(() => { document.documentElement.dataset.mode = 'dark'; });

      // Verificar escenarios de desconexión, límite equity, vacío y simulación avanzada
      for (const nextScenario of ['stale', 'limit', 'empty', 'sim']) {
        scenario = nextScenario;
        wsClient?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot(scenario) }));
        await page.waitForTimeout(200);
        if (nextScenario === 'stale') {
          await page.getByText(/Datos sin verificar/).first().waitFor();
        } else if (nextScenario === 'limit') {
          await page.getByText(/Pérdida máxima de equity alcanzada/).first().waitFor();
        } else if (nextScenario === 'sim') {
          await page.getByRole('tab', { name: 'Simulador' }).click();
          await page.getByText(/Hedge Mode virtual/).first().waitFor();
          if (captureDir) {
            await page.screenshot({ path: path.join(captureDir, 'app-simulador-1440x900.png'), fullPage: false });
          }
        }
      }
    }
  } else {
    // Móvil / Tableta (< 1024px): verificar captura + navegación móvil 5 pestañas en < 860px
    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, `app-${vp.name}.png`), fullPage: false });
    }
    if (vp.width < 860) {
      for (const label of ['Mercado', 'Gráfico', 'Operar', /Posiciones/, 'Más']) {
        await page.getByRole('navigation', { name: 'Navegación móvil de la terminal' }).getByRole('tab', { name: label }).click();
      }
      if (vp.name === '390x844' && captureDir) {
        await page.getByRole('navigation', { name: 'Navegación móvil de la terminal' }).getByRole('tab', { name: 'Operar' }).click();
        await page.waitForTimeout(120);
        await page.screenshot({ path: path.join(captureDir, 'app-movil-operar-390x844.png'), fullPage: false });
      }
    }
  }

  assert.deepEqual(errors, [], `${vp.name}: errores de consola/página: ${errors.join('; ')}`);
  console.log(`${vp.name}: OK (mount=${mountMs}ms, quotes=${apiHits.quotes}, orders=${apiHits.orders}, overflow=${overflow}px)`);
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
  assert(css.includes('.terminal-grid'), 'CSS compilado no contiene .terminal-grid');

  const captureDir = process.env.QA_CAPTURES ? path.resolve(process.env.QA_CAPTURES) : null;
  if (captureDir) fs.mkdirSync(captureDir, { recursive: true });

  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking'],
  });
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
