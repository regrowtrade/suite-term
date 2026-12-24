// Ejecutar desde apps/web tras el build. El navegador habla con FastAPI por
// un canal local y SQLite temporal. Nunca se lanza el servidor de producción.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { bundle } = require('./fase-3.cjs');

function engine() {
  const bin = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  const child = spawn(path.resolve('../../services/engine/.venv', bin),
    ['-B', path.join(__dirname, 'engine_offline.py')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = [];
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', line => pending.shift().resolve(JSON.parse(line)));
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      const error = Error(`Motor QA cerrado: ${code}`);
      pending.splice(0).forEach(p => p.reject(error));
      if (code) reject(error); else resolve();
    });
  });
  return {
    send: request => new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      child.stdin.write(JSON.stringify(request) + '\n');
    }),
    stop: () => { child.stdin.end(); return done; },
  };
}

async function run(browser, js, css, width) {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  const api = engine();
  const errors = [], requests = [], closes = [];
  let ws, timer, fail = false;
  const push = async (command = {}) => {
    const { status, json } = await api.send(command);
    assert.equal(status, 200);
    assert(json.dry_run);
    ws?.send(JSON.stringify({ type: 'state_snapshot', data: json }));
    return json;
  };
  page.on('pageerror', e => errors.push(e));
  await page.routeWebSocket('**/*', socket => {
    assert.equal(socket.url(), 'wss://qa.invalid/stream');
    ws = socket;
    timer = setInterval(() => push().catch(e => errors.push(e)), 2500);
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <html data-mode="dark" class="dark"><meta charset="utf-8"><body>
      <div class="text-xs px-4 py-1 text-muted">QA fase 5 · FastAPI local · Mercado ficticio</div>
      <div id="app"></div></body></html>` });
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(url.pathname)) return route.fulfill({ path: 'public' + url.pathname });
    if (!url.pathname.startsWith('/api/engine/')) return route.abort();
    const endpoint = url.pathname.slice('/api/engine'.length);
    requests.push(endpoint);
    if (endpoint === '/ws-token') return route.fulfill({ json: { wsUrl: 'wss://qa.invalid/stream', ticket: 'qa' } });
    if (endpoint === '/api/market/quotes' && fail) return route.fulfill({ status: 503, json: { detail: 'Sin red' } });
    const result = await api.send({ method: req.method(), path: endpoint + url.search,
      context: req.headers()['x-execution-context'], body: req.postData() ? req.postDataJSON() : undefined });
    if (endpoint.endsWith('/close/execute')) closes.push(result.status);
    await route.fulfill(result);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const capture = async (label, fullPage = true) => {
    const overflow = await page.evaluate(() => [
      document.body.scrollWidth - innerWidth, ...Array.from(document.querySelectorAll(
        'dialog[open], .terminal-layout, #simulation, #ticket, #journal, [aria-label="Mercado seleccionado"]'),
      e => e.scrollWidth - e.clientWidth),
    ]);
    assert(overflow.every(n => n <= 1), `${label} ${width}: ${overflow}`);
    if (process.env.QA_CAPTURES) {
      fs.mkdirSync(process.env.QA_CAPTURES, { recursive: true });
      if (fullPage) await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.screenshot({ path: path.join(process.env.QA_CAPTURES, `${label}-${width}.png`), fullPage });
    }
  };
  try {
    // Separar el arranque en frío de Python del tiempo de respuesta de la interfaz.
    const initial = await push();
    assert(initial.fresh && initial.session.status === 'active' && initial.positions.length === 0);
    await page.goto('https://qa.invalid/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: js });
    await page.getByText('Sesión simulada').waitFor();
    await page.getByText('Diagnóstico de lecturas').click();
    await page.getByText(/Cotizaciones verificadas/).waitFor();
    const countQuotes = () => requests.filter(path => path === '/api/market/quotes').length;
    const visibility = hidden => page.evaluate(flag => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: flag ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await visibility(true);
    await page.getByText('Cotizaciones sin confirmar', { exact: true }).waitFor();
    const n = countQuotes();
    await visibility(false);
    await page.getByText(/Cotizaciones verificadas/).waitFor();
    assert.equal(countQuotes(), n + 1);
    fail = true;
    await button('Actualizar precio actual').click();
    await page.getByText(/Cotizaciones del mercado sin verificar/).waitFor();
    assert(await button('Usar último precio').isDisabled());
    fail = false;
    await button('Actualizar precio actual').click();
    await page.getByText(/Cotizaciones verificadas/).waitFor();

    await page.getByLabel('Riesgo objetivo', { exact: true }).fill('1');
    await page.getByLabel('Apalancamiento', { exact: true }).fill('10');
    await page.getByLabel('Gatillo de cobertura', { exact: true }).fill('90');
    await page.getByRole('group', { name: 'Número de recompras' }).getByRole('button', { name: '0' }).click();
    await page.getByRole('button', { name: /Revisar LONG \/ Simulación/ }).click();
    await page.getByText(/sin esperar el cruce del límite/).waitFor();
    await button('Confirmar simulación').evaluate(el => { el.click(); el.click(); });
    await page.getByText(/Posición LONG abierta en la cartera virtual/).waitFor();
    assert.equal(requests.filter(path => path === '/api/entry/execute').length, 1);
    const opened = await push({ tick: 101 });
    assert.equal(opened.session.entries, 1);
    assert.equal(opened.account.walletBalance, 999.95);
    assert.equal(opened.account.initialMargin, 19);
    assert.equal(opened.account.unrealizedProfit, 1);
    await page.getByText(/Valoración inicial/).waitFor({ state: 'detached' });
    await button('Actualizar precio actual').click();
    await page.locator('[aria-label="Mercado seleccionado"] .text-base').filter({ hasText: '101' }).waitFor();
    await capture('diagnostico');
    await push({ expire: true });
    await page.getByText(/Precios sin verificar: SOLUSDT/).waitFor();
    assert.equal(await page.locator('.terminal-metrics dd').first().innerText(), '—');
    await capture('caducidad');
    await push({ tick: 101 });
    await page.getByText(/Precios sin verificar: SOLUSDT/).waitFor({ state: 'detached' });
    await button('Revisar cierre 50% LONG SOLUSDT').click();
    await button('Preparar cierre simulado').click();
    await button('Confirmar cierre simulado LONG').waitFor();
    await push({ tick: 102 });
    await button('Confirmar cierre simulado LONG').click();
    await page.getByText(/El precio simulado cambió/).waitFor();
    assert.equal((await push()).simulation.trades.length, 0);
    await capture('precio-cambio', false);
    await button('Preparar cierre simulado').click();
    await button('Confirmar cierre simulado LONG').click();
    await page.getByText(/Cierre simulado verificado para 1 posición/).waitFor();
    const closed = await push();
    assert.equal(closed.simulation.trades[0].net_pnl, '0.9495');
    assert.equal(closed.positions[0].long.amount, .5);
    assert.equal(closed.account.walletBalance, 1000.9245);
    assert.deepEqual(closes, [409, 200]);
    assert(!requests.some(p => p.includes('/ticker/') || p.includes('/orders/') || p.includes('/mode/')));
    assert.deepEqual(errors, []);
    await capture('cierre', false);
    console.log(`${width}px OK: 1 entrada, cambio de precio 409, reducción 50 %, neto 0.9495 USDT.`);
  } catch (err) {
    console.error(errors, await page.locator('body').innerText());
    throw err;
  } finally {
    clearInterval(timer);
    await page.close();
    await api.stop();
  }
}

async function main() {
  const js = await bundle();
  const dir = '.next/static/css';
  const css = fs.readdirSync(dir).filter(file => file.endsWith('.css'))
    .map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n').replace(/@import "[^"]+";/g, '');
  assert(css.includes('.terminal-grid'));
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
  try {
    for (const width of [1440, 768, 390]) await run(browser, js, css, width);
  } finally {
    await browser.close();
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
