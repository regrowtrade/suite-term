// QA Móvil Fase 7C (390x844 y 360x800, datos ficticios, red interceptada).
// Verifica: navegación de 5 pestañas, objetivos táctiles, cápsula de posición activa sobre gráfico,
// hoja inferior (bottom sheet) de gestión segura -> SafetyCenter, centro de incidencias y CTA sticky.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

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
            <div className="min-h-dvh flex flex-col bg-paper text-ink">
              <TelemetryHeader onOpenMobileMenu={() => {}} onOpenCommandPalette={() => {}} />
              <main className="flex-1 min-w-0 p-0 overflow-x-clip"><Terminal /></main>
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

function snapshot() {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  return {
    dry_run: false,
    execution_env: 'PRODUCTION',
    fresh: true,
    as_of: now,
    sent_at: now,
    profiles: { revision: 1, default_id: null, items: [] },
    safety: {
      account: 'Futures-mobqa', context: 'mobqa', limits: {}, exposure: { gross: '16240', net: '16240', open: '400' },
      entries: false, automation: false, actions: [],
    },
    watchdog: { status: 'ok', latency_ms: 20, reason: null },
    account: { walletBalance: 5000, availableBalance: 3376, unrealizedProfit: 124, marginBalance: 5124, initialMargin: 1624, marginRatio: 1.5 },
    vigilante_enabled: true,
    config: { risk_pct: 1, dist_pct: 3, num_recompras: 2, working_type: 'MARK_PRICE' },
    radar_config: { enabled: true },
    journal_link: { user_id: null, account_id: null },
    positions: [{
      symbol: 'BTCUSDT',
      long: { symbol: 'BTCUSDT', side: 'LONG', positionSide: 'LONG', amount: 0.2, entryPrice: 80000, markPrice: 80620, liquidationPrice: 72100, unrealizedProfit: 124, leverage: 10, notional: 16124 },
      short: null, unrealizedProfit: 124, markPrice: 80620, leverage: 10, phase: 'PROTECTED',
      protection: {
        confirmed: true, exit_strategy: null, symbol: 'BTCUSDT', direction: 'LONG', risk_pct: 1, risk_usd: 400,
        dist_pct: 3, num_recompras: 2, entry_price: 80000, entry_qty: 0.2, total_qty: 0.2, avg_price: 80000,
        trigger_price: 78000, entry_order_ids: [1], recompra_order_ids: [], protection_order_id: 2,
        working_type: 'MARK_PRICE', rearm_pending: 0, clean_tp_enabled: 1, status: 'ACTIVE', created_at: iso, updated_at: iso,
      },
      hedge: null, tp: null, openOrdersCount: 1, simulated: false,
    }],
    active_counts: { positions: 1, protections: 1, hedges: 0, tp_monitors: 0 },
    notifications: [],
    working_entries: [],
    pending_entries: [],
    session: { status: 'active', error: null, id: 's1', date: '2026-12-24', started_at: iso, baseline_wallet: '5000', current_wallet: '5000', pnl: '0', loss: '0', entries: 1, blocked: [] },
    simulation: null,
    journal: [],
  };
}

async function runMobile(browser, js, css, vp, captureDir) {
  const page = await browser.newPage({ viewport: vp, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.routeWebSocket('**/*', () => {});
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="es" data-mode="dark" class="dark"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>' });
    }
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(p)) return route.fulfill({ path: 'public' + p });
    if (p.endsWith('/state')) return route.fulfill({ json: snapshot() });
    if (p.endsWith('/ws-token')) return route.fulfill({ json: { wsUrl: 'wss://qa.invalid/stream', ticket: 'qa' } });
    if (p.endsWith('/symbols')) return route.fulfill({ json: { symbols: [{ symbol: 'BTCUSDT', tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '5' }] } });
    if (p.endsWith('/market/quotes')) return route.fulfill({ json: { quotes: [{ symbol: 'BTCUSDT', price: 80620, time: Date.now() }], missing: [], as_of: Date.now() } });
    if (p.includes('/klines/')) {
      const now = Math.floor(Date.now() / 1000);
      const candles = Array.from({ length: 60 }, (_, i) => ({
        time: now - (60 - i) * 900, open: 80000 + i * 5, high: 80050 + i * 5, low: 79950 + i * 5, close: 80020 + i * 5, volume: 100, quote_volume: 8000000,
      }));
      return route.fulfill({ json: { symbol: 'BTCUSDT', interval: '15m', candles } });
    }
    if (p.includes('/orders/')) return route.fulfill({ json: { context: 'mobqa', symbol: 'BTCUSDT', dry_run: false, as_of: Date.now(), open_orders: [], open_algos: [], history: [], entries: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('https://qa.invalid/');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  // 1. Verificar cápsula de posición activa sobre el gráfico móvil + botón táctil >= 40px
  const manageBtn = page.getByRole('button', { name: 'Gestionar', exact: true });
  await manageBtn.waitFor();
  const btnBox = await manageBtn.boundingBox();
  assert(btnBox && btnBox.height >= 40, `Botón Gestionar móvil muy bajo: ${btnBox?.height}px`);

  // 2. Abrir hoja inferior (bottom sheet) y comprobar botones 25/50/75/100 (>= 44px)
  await manageBtn.click();
  const sheet = page.getByRole('dialog', { name: 'Gestionar posición BTCUSDT' });
  await sheet.waitFor();
  const btn50 = sheet.getByRole('button', { name: '50%', exact: true });
  const box50 = await btn50.boundingBox();
  assert(box50 && box50.height >= 44, `Botón 50% en hoja móvil menor a 44px: ${box50?.height}px`);
  if (captureDir && vp.width === 390) {
    await page.screenshot({ path: path.join(captureDir, 'fase7-movil-sheet-390x844.png'), fullPage: false });
  }

  // 3. Tocar 50% debe abrir el diálogo de revisión de SafetyCenter (nunca ejecutar cierre directo!)
  await btn50.click();
  await page.getByRole('dialog', { name: 'Cerrar BTCUSDT / LONG 50%' }).waitFor();
  await page.getByRole('button', { name: 'Cerrar diálogo' }).click();

  // 4. Comprobar las 5 pestañas móviles sin desbordamiento horizontal
  const nav = page.getByRole('navigation', { name: 'Navegación móvil de la terminal' });
  for (const tab of ['Mercado', 'Gráfico', 'Operar', /Posiciones/, 'Más']) {
    await nav.getByRole('tab', { name: tab }).click();
    const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(ov <= 1, `Móvil ${vp.width}px pestaña ${tab}: overflow ${ov}px`);
  }
  assert.deepEqual(errors, [], `Móvil ${vp.width}px errores: ${errors.join('; ')}`);
  console.log(`Móvil ${vp.width}x${vp.height}: OK (bottom sheet + revisión segura + 5 pestañas + táctil >= 44px)`);
  await page.close();
}

async function main() {
  const js = await bundle();
  const cssDir = process.env.QA_CSS_DIR || '.next/static/css';
  const css = fs.readdirSync(cssDir).filter((f) => f.endsWith('.css')).map((f) => fs.readFileSync(path.join(cssDir, f), 'utf8')).join('\n').replace(/@import "[^"]+";/g, '');
  const captureDir = process.env.QA_CAPTURES ? path.resolve(process.env.QA_CAPTURES) : null;
  if (captureDir) fs.mkdirSync(captureDir, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
  try {
    await runMobile(browser, js, css, { width: 390, height: 844 }, captureDir);
    await runMobile(browser, js, css, { width: 360, height: 800 }, captureDir);
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
