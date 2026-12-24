// Desde apps/web, después del build. Requiere Playwright y Chrome; intercepta toda la red.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require(path.resolve('node_modules/esbuild'));

async function bundle() {
  const result = await build({
    stdin: {resolveDir: process.cwd(), loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import Terminal from './app/(main)/terminal/page';
      import {EngineProvider} from './app/hooks/useEngineStream';
      import {TelemetryHeader} from './components/terminal/TelemetryHeader';
      createRoot(document.getElementById('app')).render(<EngineProvider>
        <TelemetryHeader onOpenMobileMenu={()=>{}} onOpenCommandPalette={()=>{}}/>
        <main className="flex-1 min-w-0 p-4 md:p-6 overflow-y-auto overflow-x-clip"><Terminal/></main>
      </EngineProvider>)`},
    jsx: 'automatic', define: {'process.env.NODE_ENV':'"production"'}, write: false, bundle: true,
    plugins: [{name: 'offline', setup(b) {
      b.onResolve({filter:/^next\/navigation$/}, () => ({path:'nav', namespace:'fake'}));
      b.onLoad({filter:/.*/, namespace:'fake'}, () => ({contents:`
        export const useSearchParams=()=>new URLSearchParams('symbol=SOLUSDT');
        export const usePathname=()=>'/terminal';`}));
      b.onResolve({filter:/\.css$/}, () => ({path:'css', namespace:'style'}));
      b.onLoad({filter:/.*/, namespace:'style'}, () => ({contents:''}));
    }}],
  });
  return result.outputFiles[0].text;
}

function snapshot() {
  return {
    dry_run:true, fresh:true, profiles:{revision:0,items:[]}, pending_entries:[], working_entries:[],
    account:{walletBalance:1000, marginBalance:1000, initialMargin:0, unrealizedProfit:0, availableBalance:1000},
    safety:{account:'Simulación', context:'dry:qa', actions:[], exposure:{gross:'0',net:'0',open:'0'},
      limits:{trade:null,aggregate:null,exposure:null,positions:null,leverage:null}},
    watchdog:{status:'ok',latency_ms:48}, config:{risk_pct:1,dist_pct:3,num_recompras:2,working_type:'MARK_PRICE'},
    active_counts:{positions:0,protections:0,hedges:0,tp_monitors:0}, positions:[], notifications:[],
  };
}

// Fixture del escenario LONG de test_entry_profiles.py. El motor valida la aritmética.
function estimate(p) {
  if (p.risk_pct === 0.1001) return {...p, mode:p.sizing_mode, valid:true, balance:1000,
    entry_price:100, entry_qty:1, trigger_price:98.99, total_qty:1, total_notional:100, avg_price:100,
    levels:[{tag:'Entrada',qty:1,price:100,notional:100}], clean_tp:{price:101.515},
    summary:{gross:'198.99',margin:'19.899',initial_margin:'10',target:'1.001',risk:'1.01',over_target:true}};
  const levels = [
    {tag:'Entrada',qty:0.3,price:100,notional:30},
    {tag:'Recompra 1',qty:0.3,price:97,notional:29.1},
    {tag:'Recompra 2',qty:0.6,price:94.09,notional:56.454},
  ];
  return {...p, balance:1000, mode:p.sizing_mode, valid:true, errors:[], entry_price:100,
    entry_qty:0.3, entry_margin:3, risk_usd_target:10, trigger_price:90,
    ...(p.auto_protect ? {levels, total_qty:1.2, total_notional:115.55, avg_price:96.295,
      clean_tp:{price:115}, summary:{gross:'223.554',margin:'22.3554',risk:'7.554',initial_margin:'3',target:'10',over_target:false}} :
      {levels:levels.slice(0,1), total_qty:0.3, total_notional:30, avg_price:100,
        summary:{gross:'30',margin:'3',risk:null,initial_margin:'3',target:'10',over_target:false}})};
}

async function run(browser, js, css, width) {
  const page = await browser.newPage({viewport:{width,height:1000}, serviceWorkers:'block'});
  const state = snapshot();
  const errors = [], executions = [], previews = [], estimates = [];
  let socket, ttl = 30000, price = 100, time = 0, timer, holdPreview;
  const frame = () => ({...state, as_of:Date.now(), sent_at:time = Math.max(time + 1, Date.now())});
  const push = () => socket.send(JSON.stringify({type:'state_snapshot',data:frame()}));
  page.setDefaultTimeout(8500);
  page.on('pageerror', e => errors.push(e));
  page.on('console', msg => { if(msg.type()==='error' && !msg.text().includes('Failed to load')) errors.push(msg.text()); });
  await page.routeWebSocket('**/*', ws => {
    assert.equal(ws.url(),'wss://qa.invalid/stream');
    socket = ws;
    timer = setInterval(push, 2500);
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== 'qa.invalid') return route.abort();
    const p = url.pathname;
    if (p === '/') return route.fulfill({contentType:'text/html',body:`<!doctype html>
      <html data-mode="dark" class="dark"><meta charset="utf-8"><body>
      <div class="text-xs px-4 py-1 text-muted">QA / Datos ficticios · Red interceptada</div><div id="app"></div></body></html>`});
    if (/^\/logo(-mark)?(-dark)?\.png$/.test(p)) return route.fulfill({path:'public'+p});
    if (!p.startsWith('/api/engine/')) return route.abort();
    let json = {};
    if (p.endsWith('/state')) json = frame();
    else if (p.endsWith('/ws-token')) json = {wsUrl:'wss://qa.invalid/stream',ticket:'qa'};
    else if (p.includes('/ticker/')) json = {symbol:p.split('/').at(-1),price,time:Date.now()};
    else if (p.endsWith('/symbols')) json = {symbols:['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','BNBUSDT','DOGEUSDT'].map(symbol => ({symbol,tickSize:'0.01',stepSize:'0.1',minQty:'0.1',minNotional:'5'}))};
    else if (p.endsWith('/market/quotes')) {
      const symbols = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
      json = {quotes:symbols.map(symbol => ({symbol,price,time:Date.now()})),missing:[],as_of:Date.now()};
    } else if (p.includes('/orders/')) {
      const symbol = p.split('/').at(-1);
      json = {symbol,context:state.safety.context,dry_run:false,as_of:Date.now(),open_orders:[],open_algos:[],history:[],entries:[]};
    } else if (p.includes('/entry/')) {
      const body = req.postDataJSON();
      assert.equal(req.headers()['x-execution-context'], state.safety.context);
      if (p.endsWith('/profiles')) {
        assert.equal(req.method(),'PUT');
        assert.equal(body.revision,state.profiles.revision);
        for (const item of body.items) {
          assert.deepEqual(Object.keys(item).sort(), ['dist_pct','id','leverage','name','num_recompras',
            'order_type','risk_pct','sizing_mode','trailing','unload','working_type']);
        }
        json = state.profiles = {...body, revision:body.revision + 1};
      } else if (p.endsWith('/estimate')) {
        estimates.push(body);
        json = estimate(body);
      } else if (p.endsWith('/preview')) {
        previews.push(body);
        if (holdPreview) await holdPreview;
        json = {...estimate(body), plan_id:`qa-${previews.length}`, expires_at:Date.now() + ttl};
      } else if (p.endsWith('/execute')) {
        assert(state.dry_run);
        const {request_id, plan_id, ...params} = body;
        assert.match(request_id,/^[a-f0-9-]{36}$/);
        assert.equal(plan_id,`qa-${previews.length}`);
        assert.deepEqual(params,previews.at(-1));
        executions.push(body);
        json = {...estimate(params), dry_run:true, simulation:{opened:true}};
      } else throw Error(p);
    } else if (req.method() !== 'GET') throw Error(p);
    return route.fulfill({json});
  });
  await page.goto('https://qa.invalid/');
  await page.addStyleTag({content:css});
  await page.addScriptTag({content:js});
  const button = name => page.getByRole('button',{name,exact:true});
  const click = name => button(name).click();
  const field = name => page.getByLabel(name,{exact:true});
  const dialog = page.locator('dialog[open]');
  const review = 'Revisar LONG / Simulación';
  const profiles = 'Perfiles de operación';
  const closed = () => dialog.waitFor({state:'detached'});
  const report = async label => {
    const overflow = await page.evaluate(() => [document.body.scrollWidth-innerWidth,
      ...Array.from(document.querySelectorAll('dialog[open], #ticket, [role=tablist], .terminal-layout, header, #levels, #orders'),
        el => el.scrollWidth - el.clientWidth)]);
    assert(overflow.every(x => x <= 1),`${label} ${width}: ${overflow}`);
    if (process.env.QA_CAPTURES) await page.screenshot({
      path:path.join(process.env.QA_CAPTURES,`${label}-${width}.png`), fullPage:!(await dialog.count()),
    });
  };
  try {
    await page.getByText(/Actualizado hace/).first().waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="Precio límite"]')?.value==='100');
    assert.equal(await field('Apalancamiento').inputValue(),'');
    await field('Apalancamiento').fill('10');
    await field('Gatillo de cobertura').fill('90');
    await page.getByText(/7,554 USDT/).waitFor();
    assert.equal(estimates.length,1);
    assert.equal(previews.length,0);
    if (width===768) await click('Cambiar a modo claro');
    await report('boleta');
    if (width===390) {
      await click('Cambiar modo de ejecución');
      await button('Activar modo real').waitFor();
      await click('Seguir en simulación');
      assert.equal(state.dry_run,true);
      await page.evaluate(() => window.scrollTo({top:600,behavior:'instant'}));
      const emergency = await button('Emergencia y límites').boundingBox();
      assert(emergency && emergency.y>=56 && emergency.y<150);
      await page.evaluate(() => window.scrollTo({top:0,behavior:'instant'}));
    }
    if (width>=768) {
      // Verifica también el ancho disponible con la barra lateral de 16rem.
      await page.evaluate(() => {document.getElementById('app').style.marginLeft='16rem';});
      const overflow = await page.evaluate(() => Array.from(document.querySelectorAll(
        'header, #ticket, .terminal-layout, [role=tablist], #levels'), x => x.scrollWidth-x.clientWidth));
      assert(overflow.every(x => x<=1),`Con barra lateral ${width}: ${overflow}`);
      await page.evaluate(() => {document.getElementById('app').style.marginLeft='';});
    }
    await click(profiles);
    await field('Nombre del perfil').fill('Dos recompras');
    await click('Guardar perfil');
    await closed();
    await field('Apalancamiento').fill('12');
    await click(profiles);
    await report('perfiles');
    await click('Aplicar');
    assert.equal(await field('Apalancamiento').inputValue(),'10');
    assert.equal(previews.length,0);
    assert.equal(executions.length,0);
    await click(review);
    await dialog.waitFor();
    await report('revision');
    await button('Confirmar simulación').evaluate(btn => {btn.click();btn.click();});
    await page.getByText(/Plan simulado/).waitFor();
    assert.equal(executions.length,1);
    assert.equal(previews.length,1);
    if (width===1440) {
      push();
      await click(profiles);
      await click('Actualizar');
      await field('Nombre del perfil').fill('Perfil editado');
      await click('Confirmar cambios');
      await closed();
      assert.equal(state.profiles.items[0].name,'Perfil editado');
      await click(profiles);
      state.profiles.revision++;
      push();
      await page.getByText(/Lista sin verificar/).waitFor();
      assert(await button('Aplicar').isDisabled());
      await click('Cerrar perfiles');
      await click(profiles);
      await click('Eliminar');
      await click('Confirmar eliminación');
      await closed();
      assert.equal(state.profiles.items.length,0);
      ttl=900;
      await click(review);
      await page.getByText(/La propuesta caducó/).waitFor();
      assert(await button('Confirmar simulación').isDisabled());
      await click('Volver');
      ttl=30000;
      await click('Por margen');
      await click('0');
      await field('Margen inicial').fill('10');
      await field('Riesgo objetivo').fill('0,1001');
      await click(review);
      await dialog.getByText(/supera el objetivo por el redondeo/).waitFor();
      assert(await button('Confirmar simulación').isDisabled());
      await dialog.getByRole('checkbox').check();
      assert(await button('Confirmar simulación').isEnabled());
      await click('Volver');
      await click('Por gatillo');
      await click('2');
      await field('Riesgo objetivo').fill('1');
      let release;
      holdPreview = new Promise(resolve => { release=resolve; });
      const requested = page.waitForRequest(r => r.url().endsWith('/entry/preview'));
      const received = page.waitForResponse(r => r.url().endsWith('/entry/preview'));
      await click(review);
      await requested;
      await field('Gatillo de cobertura').fill('');
      release();
      await received;
      await field('Gatillo de cobertura').fill('90');
      await page.getByText(/7,554 USDT/).waitFor();
      assert.equal(await dialog.count(),0);
      assert.equal(executions.length,1);
      await page.getByRole('switch',{name:'Auto-proteger'}).click();
      await click(review);
      assert(await button('Confirmar simulación').isDisabled());
      await click('Volver');
      await page.getByRole('switch',{name:'Auto-proteger'}).click();
      state.safety.limits.trade='5';
      push();
      await page.getByText(/supera el límite por operación/).waitFor();
      assert(await button(review).isDisabled());
      state.safety.limits.trade=null;
      push();
      await click('Mercado');
      await click('Por margen');
      await field('Margen inicial').fill('3');
      await click(review);
      await dialog.waitFor();
      price=101;
      await waitForTicker(page,price);
      await page.getByText(/Cambió el precio de mercado/).waitFor();
      assert(await button('Confirmar simulación').isDisabled());
      price=100;
      await waitForTicker(page,price);
      assert(await button('Confirmar simulación').isDisabled());
      state.dry_run=false;
      state.safety.context='other:qa';
      state.safety.account='QA-local';
      push();
      await closed();
      assert.equal(await field('Apalancamiento').inputValue(),'');
      await field('Apalancamiento').fill('10');
      await field('Gatillo de cobertura').fill('90');
      await click('Revisar LONG / Real');
      await button('Enviar LONG a Binance').waitFor();
      state.safety.account='QA-otra';
      state.safety.context='changed:qa';
      push();
      await closed();
      assert.equal(await field('Apalancamiento').inputValue(),'');
      await click('Short');
      await field('Gatillo de cobertura').fill('90');
      await field('Apalancamiento').fill('10');
      await page.getByText(/por encima de la entrada/).waitFor();
      await page.locator('button[data-symbol="ETHUSDT"]').click();
      assert.equal(await field('Gatillo de cobertura').inputValue(),'');
      assert.equal(await field('Apalancamiento').inputValue(),'');
      assert.equal(executions.length,1);
    }
    assert.deepEqual(errors,[]);
    console.log(`${width}px: OK. Estimaciones ${estimates.length}, revisiones ${previews.length}, simulaciones ${executions.length}.`);
  } catch(e) {
    console.error(errors, await page.locator('body').innerText());
    throw e;
  } finally { clearInterval(timer); await page.close(); }
}

async function waitForTicker(page, price) {
  // El diálogo es modal: se espera la siguiente consulta agrupada.
  await page.waitForResponse(r => r.url().includes('/market/quotes'));
  await page.waitForFunction(value => document.querySelector('[aria-label="Mercado seleccionado"] .text-base')?.textContent === String(value),price);
}

async function main() {
  const js = await bundle();
  const dir = '.next/static/css';
  const css = fs.readdirSync(dir).filter(f => f.endsWith('.css')).map(f =>
    fs.readFileSync(path.join(dir,f),'utf8')).join('\n').replace(/@import "[^"]+";/g,'');
  assert(css.includes('.terminal-grid'));
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try {
    await Promise.all([1440,768,390].map(w => run(browser,js,css,w)));
  } finally { await browser.close(); }
}

main().catch(e => {console.error(e);process.exitCode=1;});
