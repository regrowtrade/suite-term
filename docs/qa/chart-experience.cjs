// Desde apps/web, con Playwright y Chromium instalados para QA:
// node ../../docs/qa/chart-experience.cjs [directorio-de-capturas]
// El gráfico se monta aislado; datos sintéticos, sin cookies, motor ni acceso a Binance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const web = require('node:module').createRequire(path.resolve('package.json'));
const { chromium } = web('playwright');

async function mount(page) {
  const bundle = await web('esbuild').build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { PriceLadderChart } from './components/terminal/PriceLadderChart';
        const root = createRoot(document.getElementById('root'));
        window.dispose = () => root.unmount();
        root.render(<PriceLadderChart fillContainer symbol="BANANAUSDT" priceLines={[]} wallet={1000}
          onPrepare={(drawing,risk) => window.plan = { drawing, risk }}
          onSelectPrice={price => window.selection = price}/>);
      `,
      loader: 'tsx', resolveDir: process.cwd(),
    },
    bundle: true, write: false, jsx: 'automatic', tsconfig: 'tsconfig.json',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const css = fs.readFileSync('app/globals.css', 'utf8').replace(/@import url.*;/, '');
  const styles = await web('postcss')([web('@tailwindcss/postcss')()]).process(css, { from: path.resolve('app/globals.css') });
  await page.route('**/*', route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html data-mode="dark"><body style="margin:0"><div style="height:100dvh" id="root"></div></body></html>' })
    : route.abort());
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: styles.css + '\n' + fs.readFileSync('app/(main)/terminal/terminal.css', 'utf8') });
  await page.evaluate(() => {
    window.unexpected = [];
    window.fetch = async (url, init) => {
      if (init?.method || !url.startsWith('/api/engine/api/klines/')) {
        window.unexpected.push(url);
        throw Error('Solicitud inesperada');
      }
      const interval = new URL(url, location.href).searchParams.get('interval');
      const step = parseInt(interval) * 60;
      const closeAt = i => Number((5 + 0.12*Math.sin(i/8) + 0.34*Math.sin(i/43) + 0.08*Math.cos(i/3) + 0.023*Math.sin(i*13.2)).toFixed(3));
      const now = Math.floor(Date.now()/1000/step);
      const candles = Array.from({ length: 500 }, (_, i) => {
        const open = closeAt(i-1), close = closeAt(i);
        return { time: (now+i-499)*step, open, close, volume: 20+i%47,
          high: Number((Math.max(open,close)+0.013).toFixed(3)), low: Number((Math.min(open,close)-0.013).toFixed(3)) };
      });
      window.last = candles.at(-1);
      return Response.json({ symbol: 'BANANAUSDT', interval, candles, tick_size: '0.001', session_complete: true });
    };
    window.WebSocket = class {
      constructor(url) {
        const b = window.last;
        const k = { s: 'BANANAUSDT', i: url.split('_').at(-1), o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, q: 0, t: b.time*1000 };
        this.timer = setInterval(() => this.onmessage?.({ data: JSON.stringify({ E: Date.now(), k }) }), 300);
      }
      close() { clearInterval(this.timer); }
    };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
}

async function verify(page) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const capture = async name => {
    if (process.argv[2]) await page.screenshot({ path: path.join(process.argv[2], `${name}.png`) });
  };
  await mount(page);
  await page.waitForFunction(() => document.querySelector('.chart-stream')?.textContent.includes(':'));
  const before = await page.locator('.legend-header').innerText();
  await page.mouse.move(500, 260);
  await page.waitForFunction(text => document.querySelector('.legend-header').innerText !== text, before);
  for (const mode of ['Imán OHLC', 'Flecha', 'Cruceta libre']) {
    await click('Cursor');
    await click(mode);
  }
  const cross = page.locator('.legend-study').filter({ hasText: 'EMA Cross' });
  for (const direction of ['bull', 'bear']) {
    const dot = page.locator(`circle[data-ema-cross="${direction}"]`).first();
    assert.equal(await dot.getAttribute('r'), '3');
  }
  await cross.getByRole('button').first().click();
  assert.equal(await cross.getAttribute('data-hidden'), 'true');
  assert.equal(await page.locator('[data-ema-cross]').count(), 0);
  await cross.getByRole('button').first().click();
  await page.waitForSelector('circle[data-ema-cross]');
  await capture('ema-cross');
  await click('Fibonacci');
  await page.mouse.click(340, 470);
  await page.mouse.click(1050, 138);
  const fib = page.locator('[data-drawing="fib"]');
  assert.match(await fib.textContent(), /0.66 /);
  await capture('fibonacci');
  const anchor = fib.locator('circle').last();
  const origin = await anchor.boundingBox();
  await page.mouse.move(origin.x+5, origin.y+5);
  await page.mouse.down();
  await page.mouse.move(origin.x+75, origin.y+40, { steps: 10 });
  await page.mouse.up();
  assert.ok((await anchor.boundingBox()).x > origin.x+40);
  await click('Configurar dibujo');
  await page.getByLabel('Colorear zonas entre niveles').uncheck();
  await click('Guardar dibujo');
  assert.equal(await fib.locator('rect').count(), 0);
  await click('Deshacer');
  assert.ok(await fib.locator('rect').count() > 0);
  await fib.locator('text').nth(2).click();
  await click('Borrar');
  await click('Indicadores');
  await page.getByLabel('Buscar indicador').fill('BB');
  await click('Bandas de Bollinger · BB');
  await click('Cerrar indicadores');
  for (const action of ['Escala logarítmica', 'Escala porcentual', 'Escala porcentual', 'Acercar', 'Alejar', '3m']) await click(action);
  await page.waitForFunction(() => document.querySelector('.legend-header')?.textContent.includes('3m') &&
    document.querySelector('.chart-stream')?.textContent.includes(':'));
  for (const [kind, x, y, x2, y2] of [['Long', 860, 300, 1100, 370], ['Short', 610, 260, 770, 200]]) {
    await click(`Posición ${kind}`);
    await page.mouse.click(x, y);
    await page.mouse.click(x2, y2);
    await page.waitForSelector(`[data-drawing="${kind.toLowerCase()}"]`);
    if (kind === 'Long') await capture('long');
    await click('Configurar dibujo');
    await click('Simular en boleta');
    const plan = await page.evaluate(() => window.plan);
    assert.equal(plan.drawing.kind, kind.toLowerCase());
    assert.equal(plan.risk, 10);
  }
  assert.equal(await page.evaluate(() => window.selection), undefined);
  await click('Maximizar gráfico');
  await click('Restaurar gráfico');
  await click('Ocultar dibujos');
  for (const width of [830, 600, 390, 320]) {
    await page.setViewportSize({ width, height: width === 830 ? 345 : 520 });
    assert.ok(await page.locator('.chart-controls').evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.evaluate(() => document.documentElement.dataset.mode = 'light');
  await page.evaluate(() => window.dispose());
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);
  assert.deepEqual(errors, []);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    await verify(await browser.newPage({ viewport: { width: 1364, height: 644 } }));
    console.log('OK · gráfico, dibujos, indicadores y borradores Long/Short');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
