// QA Rendimiento y Estabilidad Prolongada Fase 7F (datos ficticios, red interceptada).
// Uso estándar (rápido ~15s):
//   node ../../docs/qa/fase-7-performance.cjs
// Uso prolongado independiente (4–8 horas):
//   $env:QA_SOAK_MINUTES='240'; node ../../docs/qa/fase-7-performance.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

const SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT',
  'LINKUSDT', 'DOTUSDT', 'LTCUSDT', 'TRXUSDT', 'UNIUSDT', 'ATOMUSDT', 'NEARUSDT', 'OPUSDT',
  'ARBUSDT', 'SUIUSDT', 'APTUSDT', 'INJUSDT',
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
                <main className="flex-1 min-w-0 min-h-0 p-0 overflow-x-clip terminal-shell-main"><Terminal /></main>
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
    plugins: [{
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
    }],
  });
  return result.outputFiles[0].text;
}

function makeSnapshot(posCount, tick = 0) {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const positions = SYMBOLS.slice(0, posCount).map((sym, idx) => {
    const base = 100 + idx * 15;
    const mark = Number((base + Math.sin((tick + idx) / 3) * 1.5).toFixed(2));
    const pnl = Number(((mark - base) * 2).toFixed(2));
    return {
      symbol: sym,
      long: { symbol: sym, side: 'LONG', positionSide: 'LONG', amount: 2, entryPrice: base, markPrice: mark, liquidationPrice: base * 0.85, unrealizedProfit: pnl, leverage: 10, notional: mark * 2 },
      short: null, unrealizedProfit: pnl, markPrice: mark, leverage: 10, phase: 'PROTECTED',
      protection: null, hedge: null, tp: null, openOrdersCount: 1, simulated: false,
    };
  });
  return {
    dry_run: false, execution_env: 'PRODUCTION', fresh: true, as_of: now, sent_at: now,
    profiles: { revision: 1, default_id: null, items: [] },
    safety: { account: 'Futures-perf', context: 'perf7f', limits: {}, exposure: { gross: String(posCount * 200), net: String(posCount * 200), open: String(posCount * 10) }, entries: false, automation: false, actions: [] },
    watchdog: { status: 'ok', latency_ms: 15, reason: null },
    account: { walletBalance: 25000, availableBalance: 20000, unrealizedProfit: positions.reduce((s, p) => s + p.unrealizedProfit, 0), marginBalance: 25000, initialMargin: 5000, maintMargin: 200, marginRatio: 0.8 },
    vigilante_enabled: true,
    config: { risk_pct: 1, dist_pct: 3, num_recompras: 2, working_type: 'MARK_PRICE' },
    radar_config: { enabled: true },
    journal_link: { user_id: null, account_id: null },
    positions,
    active_counts: { positions: positions.length, protections: positions.length, hedges: 0, tp_monitors: 0 },
    notifications: [], working_entries: [], pending_entries: [],
    session: { status: 'active', error: null, id: 's1', date: '2026-12-24', started_at: iso, baseline_wallet: '25000', current_wallet: '25000', pnl: '0', loss: '0', entries: 0, blocked: [] },
    simulation: null, journal: [],
  };
}

async function bench(browser, js, css, posCount, burstSeconds = 6) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  let wsCount = 0;
  let httpRequests = 0;
  let engineWs = null;
  let tick = 0;
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.routeWebSocket('**/*', (ws) => {
    wsCount += 1;
    if (!ws.url().includes('fstream.binance.com')) engineWs = ws;
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="es" data-mode="dark" class="dark"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>' });
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(p)) return route.fulfill({ path: 'public' + p });
    httpRequests += 1;
    if (p.endsWith('/state')) return route.fulfill({ json: makeSnapshot(posCount, tick) });
    if (p.endsWith('/ws-token')) return route.fulfill({ json: { wsUrl: 'wss://qa.invalid/stream', ticket: 'qa' } });
    if (p.endsWith('/symbols')) return route.fulfill({ json: { symbols: SYMBOLS.map((s) => ({ symbol: s, tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '5' })) } });
    if (p.endsWith('/market/quotes')) {
      const syms = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
      return route.fulfill({ json: { quotes: syms.map((s, i) => ({ symbol: s, price: 100 + i * 15, time: Date.now() })), missing: [], as_of: Date.now() } });
    }
    if (p.includes('/klines/')) {
      const now = Math.floor(Date.now() / 1000);
      const candles = Array.from({ length: 120 }, (_, i) => ({ time: now - (120 - i) * 900, open: 100, high: 102, low: 98, close: 101, volume: 50, quote_volume: 5050 }));
      return route.fulfill({ json: { symbol: 'BTCUSDT', interval: '15m', candles } });
    }
    if (p.includes('/orders/')) return route.fulfill({ json: { context: 'perf7f', symbol: 'BTCUSDT', dry_run: false, as_of: Date.now(), open_orders: [], open_algos: [], history: [], entries: [] } });
    return route.fulfill({ json: {} });
  });

  const t0 = Date.now();
  await page.goto('https://qa.invalid/');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  await page.getByText('Emergencia y límites').waitFor();
  const mountMs = Date.now() - t0;

  // Marcar identidad del canvas y enfocar un campo de la boleta para comprobar estabilidad bajo ráfagas
  await page.evaluate(() => {
    const c = document.querySelector('.chart-slot canvas');
    if (c) c.dataset.perfCanvas = 'ok';
    window.__domMutations = 0;
    const obs = new MutationObserver((list) => { window.__domMutations += list.length; });
    obs.observe(document.getElementById('app'), { subtree: true, childList: true, characterData: true });
    window.__perfObs = obs;
  });
  const triggerInput = page.getByLabel('Gatillo de cobertura');
  await triggerInput.focus();
  await triggerInput.fill('92');

  const heapStart = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
  const startReq = httpRequests;
  const burstEnd = Date.now() + burstSeconds * 1000;
  let framesSent = 0;
  while (Date.now() < burstEnd) {
    tick += 1;
    framesSent += 1;
    engineWs?.send(JSON.stringify({ type: 'state_snapshot', data: makeSnapshot(posCount, tick) }));
    await page.waitForTimeout(400);
  }
  const heapEnd = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
  const results = await page.evaluate(() => {
    window.__perfObs?.disconnect();
    const c = document.querySelector('.chart-slot canvas');
    return {
      canvasPreserved: c?.dataset.perfCanvas === 'ok',
      mutations: window.__domMutations || 0,
      focusPreserved: document.activeElement?.getAttribute('aria-label') === 'Gatillo de cobertura',
      inputValue: document.activeElement?.value ?? '',
    };
  });

  assert.equal(results.canvasPreserved, true, `${posCount} pos: el gráfico se recreó durante la ráfaga`);
  assert.equal(results.focusPreserved, true, `${posCount} pos: la boleta perdió el foco durante actualizaciones`);
  assert.equal(results.inputValue, '92', `${posCount} pos: el campo editado se sobrescribió`);
  assert(wsCount <= 2, `${posCount} pos: conexiones WebSocket redundantes (${wsCount})`);
  assert.deepEqual(errors, [], `${posCount} pos errores: ${errors.join('; ')}`);

  const reqPerMin = Number((((httpRequests - startReq) / burstSeconds) * 60).toFixed(1));
  const heapDeltaKb = heapStart && heapEnd ? Math.round((heapEnd - heapStart) / 1024) : null;
  console.log(
    `[Perf ${String(posCount).padStart(2, ' ')} pos] mount=${mountMs}ms | frames=${framesSent} | ws=${wsCount} | ` +
    `http/min=${reqPerMin} | domMutations=${results.mutations} | heapDeltaKB=${heapDeltaKb ?? 'n/a'} | ` +
    `canvasPreserved=true | focusPreserved=true`
  );
  await page.close();
}

async function main() {
  const js = await bundle();
  const cssDir = process.env.QA_CSS_DIR || '.next/static/css';
  const css = fs.readdirSync(cssDir).filter((f) => f.endsWith('.css')).map((f) => fs.readFileSync(path.join(cssDir, f), 'utf8')).join('\n').replace(/@import "[^"]+";/g, '');
  const soakMinutes = Number(process.env.QA_SOAK_MINUTES || '0');
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking', '--enable-precise-memory-info'],
  });
  try {
    for (const count of [1, 5, 10, 20]) {
      await bench(browser, js, css, count, soakMinutes > 0 ? Math.max(10, Math.floor((soakMinutes * 60) / 4)) : 5);
    }
    if (soakMinutes > 0) {
      console.log(`Prueba prolongada completada (${soakMinutes} min configurados).`);
    } else {
      console.log('Benchmark rápido completado (~20 s reales). Para soak de 4–8h ejecutar con QA_SOAK_MINUTES=240..480.');
    }
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
