// Desde apps/web: node ../../docs/qa/fase-6-equity.cjs. Sin red ni motor.
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require(path.resolve('node_modules/esbuild'));

const output = buildSync({
  entryPoints: ['components/terminal/EntrySummary.tsx'],
  bundle: true, platform: 'node', format: 'cjs', write: false,
}).outputFiles[0].text;
const loaded = new Module(path.resolve('components/terminal/__equity_qa.cjs'));
loaded.filename = path.resolve('components/terminal/__equity_qa.cjs');
loaded.paths = Module._nodeModulePaths(process.cwd());
loaded._compile(output, loaded.filename);
const { planIssue } = loaded.exports;

const plan = {
  valid: true, errors: [], leverage: 10, entry_qty: 1, entry_price: 100,
  summary: { gross: '100', margin: '10', risk: '2' },
};
const snapshot = {
  dry_run: true,
  safety: { limits: { equity_loss: '10' }, exposure: null },
  session: { status: 'active', blocked: [], entries: 0, loss: '0' },
  account: { availableBalance: 1000 },
  positions: [],
  simulation: { fee_rate: '0' },
};
assert.match(planIssue(plan, snapshot), /Patrimonio sin verificar/);
snapshot.safety.equity_loss = { status: 'incomplete', reason: 'Datos incompletos.' };
assert.equal(planIssue(plan, snapshot), 'Datos incompletos.');
snapshot.safety.equity_loss = { status: 'verified', reason: null };
assert.equal(planIssue(plan, snapshot), '');
snapshot.dry_run = false;
assert.match(planIssue(plan, snapshot), /Patrimonio sin verificar/);
snapshot.safety.equity_loss = {
  status: 'verified',
  baseline_equity: '1000',
  net_external_flow: '0',
  adjusted_baseline: '1000',
  current_equity: '1000',
  loss: '0',
  started_at: new Date().toISOString(),
  as_of: Date.now(),
  reason: null,
};
assert.equal(planIssue(plan, snapshot), '');
snapshot.session.blocked = ['Límite alcanzado.'];
assert.equal(planIssue(plan, snapshot), 'Límite alcanzado.');
console.log('Equity de boleta: 6 casos offline aprobados.');
