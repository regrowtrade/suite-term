// Desde apps/web: NODE_PATH=<directorio node_modules de Playwright> node ../../docs/qa/fase-6-residual.cjs
// Componente aislado: respuestas ficticias en memoria, sin motor, credenciales ni órdenes.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

async function main() {
  const js = (await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, {useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {SafetyCenter} from './components/terminal/SafetyCenter';
      function App() {
        const [target, setTarget] = useState(null);
        const [, update] = useState(0);
        window.rerender = () => update(x => x + 1);
        return <><button onClick={() => setTarget({scope:'LEG',symbol:'SOLUSDT',leg:'LONG',percent:50})}>Abrir prueba</button>
          <SafetyCenter target={target} onTarget={setTarget} clock={Date.now()}/></>;
      }
      createRoot(document.getElementById('app')).render(<App/>);` },
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, bundle: true, write: false,
    plugins: [{ name: 'fake-engine', setup(b) {
      b.onResolve({ filter: /useEngineStream$/ }, () => ({ path: 'hook', namespace: 'mock' }));
      b.onResolve({ filter: /engineClient$/ }, () => ({ path: 'client', namespace: 'mock' }));
      b.onLoad({ filter: /^hook$/, namespace: 'mock' }, () => ({ contents: `
        export function useEngine() { return {snapshot:window.fixture, engineOnline:true, refreshSnapshot:async()=>{}} }` }));
      b.onLoad({ filter: /^client$/, namespace: 'mock' }, () => ({ contents: `
        export const engineApi = {
          safetyPreview: async (...args) => { window.calls.push(['preview',...args]); return window.plan },
          recheck: async (...args) => { window.calls.push(['recheck',...args]); return window.recheckResult },
          safetyExecute: async () => { throw Error('PROHIBIDO ejecutar cierre') }
        };` }));
    } }],
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
  try {
    for (const width of [1440, 768, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      const errors = [], requests = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.routeWebSocket('**/*', ws => { errors.push(`WebSocket inesperado: ${ws.url()}`); ws.close(); });
      await page.route('**/*', route => {
        requests.push(route.request().url());
        if (route.request().url() === 'https://qa.invalid/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="app"></div></body></html>' });
        return route.abort();
      });
      await page.goto('https://qa.invalid/');
      await page.evaluate(() => {
        window.calls = [];
        window.fixture = { dry_run:false, fresh:true, as_of:Date.now(), positions:[], safety:{
          context:'fixture', account:'QA ficticia', actions:[], limits:{}, entries:false, automation:false, exposure:{open:'0'}
        }};
        window.plan = { mode:'REAL', expires_at:Date.now()+30000, untouched:[], pending_symbols:[], costs:{},
          rows:[{ symbol:'SOLUSDT', before:{LONG:{qty:'2'}}, close:{LONG:'1'}, after:{LONG:'1'},
            covered:'2', trigger:'90', cancel:[], cleanup:[], external:[], tp:true, hedge:false,
            residual:{ direction:'LONG', registered_qty:'2', registered_trigger:'90', registered_algo_id:7,
              working_type:'MARK_PRICE', observed_algo:{ algo_id:7, quantity:'2', trigger_price:'90',
                working_type:'MARK_PRICE', side:'SELL', position_side:'SHORT', status:'NEW' },
              observed_algos_count:1, open_rebuys:['11'], open_tp:'12', has_hedge:false,
              remaining_qty:'1', required_qty:'1', excess_qty:'1', excess_source:'observed',
              blockers:[], checked_at:null } }] };
        window.recheckResult = { id:'qa-review', status:'REVIEW', updated_at:new Date().toISOString(),
          rows:[{symbol:'SOLUSDT',message:'Cobertura pendiente',required_qty:'1',trigger:'90',remaining:{LONG:'1'},orders_left:['4'],
            residual:{ direction:'LONG', registered_qty:'2', registered_trigger:'90', registered_algo_id:7,
              working_type:'MARK_PRICE', observed_algo:{ algo_id:7, quantity:'2', trigger_price:'90',
                working_type:'MARK_PRICE', side:'SELL', position_side:'SHORT', status:'NEW' },
              observed_algos_count:1, open_rebuys:[], open_tp:null, has_hedge:false,
              remaining_qty:'1', required_qty:'1', excess_qty:'1', excess_source:'observed',
              blockers:['La cantidad de cobertura observada (2) difiere del remanente (1).'],
              checked_at:new Date().toISOString() }}] };
      });
      await page.addScriptTag({ content: js });
      const button = name => page.getByRole('button', { name, exact:true });
      await button('Abrir prueba').click();
      await button('Preparar y verificar en Binance').click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('Asistente de cobertura residual / antes del cierre').waitFor();
      for (const text of ['Posición restante prevista: LONG: 1.', 'Cantidad de cobertura registrada: 2 · Gatillo registrado: 90.',
        'Orden condicional observada en Binance: #7', 'Exceso estimado frente al remanente',
        'Estos datos no confirman una orden activa', 'la cobertura registrada puede superar el remanente',
        'No hay sustitución atómica garantizada', 'Este asistente no ajusta ni reactiva protección.']) {
        assert(await dialog.getByText(text, { exact:false }).count(), `Falta: ${text}`);
      }
      await button('Cerrar diálogo').click();
      await page.evaluate(() => { window.fixture.safety.actions = [window.recheckResult]; window.rerender(); });
      assert(await page.getByText('Cobertura residual pendiente de verificación en Binance: SOLUSDT.', { exact: false }).count(), 'Falta aviso persistente');
      await button('Emergencia y límites').click();
      await dialog.getByText('Asistente de cobertura residual / después del cierre').waitFor();
      for (const text of ['Estado: Revisión manual requerida.', 'Cantidad requerida informada por el motor: 1 · Gatillo registrado: 90.',
        'Cobertura observada en Binance: #7', 'La cantidad de cobertura observada (2) difiere del remanente (1).',
        'No se considera verificada la protección', 'mantén la revisión manual', 'no rearma recompras ni trailing',
        'Restante LONG: 1']) assert(await dialog.getByText(text, {exact:false}).count(), `Falta: ${text}`);
      await button('Reconciliar y retirar órdenes propias si ya no hay posición').click();
      await page.waitForFunction(() => window.calls.some(c => c[0] === 'recheck'));
      await dialog.getByText('Asistente de cobertura residual / después del cierre').waitFor();
      assert.deepEqual(await page.evaluate(() => window.calls.map(c => c[0])), ['preview','recheck']);
      assert.deepEqual(errors, []);
      assert.deepEqual(requests, ['https://qa.invalid/']);
      console.log(`${width}px OK: preview 2 > restante 1; REVIEW y reconciliación simulada permanecen en revisión; sin red ni ejecución.`);
      await page.close();
    }
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
