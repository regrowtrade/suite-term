'use client';

import { useEffect, useRef, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, EngineSnapshot, RiskLimits, SafetyAction, SafetyPlan, SafetyTarget, SimulationClosePlan, SimulationCloseResult } from '@/app/lib/engineClient';
import { amount } from './EntrySummary';

const labels = {
  VERIFIED: 'Completado y verificado', REVIEW: 'Revisión manual requerida',
  PARTIAL: 'Parcialmente completado', EXECUTING: 'Ejecutando', SKIPPED: 'Sin envío',
  RECONCILED: 'Reconciliado con diferencias',
};
const limits = {
  trade: 'Riesgo por operación (USDT)', aggregate: 'Riesgo agregado (USDT)',
  exposure: 'Nocional bruto por símbolo (USDT)', leverage: 'Apalancamiento máximo',
  positions: 'Símbolos simultáneos', daily_loss: 'Pérdida máxima de sesión (USDT)',
  daily_trades: 'Entradas máximas por sesión', balance_reserve: 'Reserva mínima de saldo (USDT)',
};
type Props = { target: SafetyTarget | null; onTarget: (v: SafetyTarget | null) => void; clock: number };

const pending = (a: SafetyAction) => ['REVIEW', 'PARTIAL', 'EXECUTING'].includes(a.status);
const value = (v?: string | number | null) => v == null ? '—' :
  Number(v).toLocaleString('es-ES', { maximumFractionDigits: 8 });

export function SafetyCenter(props: Props) {
  const { snapshot, engineOnline } = useEngine();
  const [open, setOpen] = useState(false);
  const safety = snapshot?.safety;
  const age = snapshot?.as_of && props.clock ? Math.max(0, Math.floor((props.clock - snapshot.as_of) / 1000)) : null;
  const fresh = engineOnline && snapshot?.fresh && age !== null && age < 12;
  const reviews = safety?.actions.filter(pending).length;
  return (
    <section className="console-panel sticky top-14 z-[100] px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className={snapshot?.dry_run ? 'chip chip-accent' : snapshot ? 'chip chip-bad' : 'chip'}>
          {snapshot ? snapshot.dry_run ? 'Simulación' : `Real / ${safety?.account}` : 'Modo sin confirmar'}
        </span>
        <span className={`order-3 sm:order-none ${fresh ? 'text-muted' : 'text-accent'}`}>
          {fresh ? 'Actualizado' : 'Sin confirmar'} {age !== null && `hace ${age} s`}
        </span>
        <span className="order-4 sm:order-none text-muted">Riesgo abierto <span className="measured text-ink">{value(fresh ? safety?.exposure?.open : null)} USDT</span></span>
        <button type="button" className="btn-danger ml-auto" onClick={() => setOpen(true)}>
          <ShieldAlert size={15} /> Emergencia y límites
        </button>
      </div>
      {!fresh && <p role="alert" className="pt-2 text-accent">Datos sin verificar. Entradas bloqueadas. {snapshot?.dry_run ? 'Revisa la cartera simulada.' : 'Comprueba posiciones y órdenes en Binance.'}</p>}
      {safety?.entries && <p className="pt-1 text-accent">Nuevas entradas pausadas.</p>}
      {safety?.automation && <p className="pt-1 text-accent">Vigilante, trailing, descarga y rearme en pausa.</p>}
      {!!reviews && <button className="pt-1 text-accent underline" onClick={() => setOpen(true)}>{reviews} acciones pendientes de revisión</button>}
      {(open || props.target) && <SafetyDialog key={safety?.context} {...props} snapshot={snapshot} online={engineOnline}
        dismiss={() => { setOpen(false); props.onTarget(null); }} />}
    </section>
  );
}

function SafetyDialog({ target, onTarget, clock, snapshot, online, dismiss }: Props & {
  snapshot: EngineSnapshot | null; online: boolean; dismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const running = useRef(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [qty, setQty] = useState('');
  const [phrase, setPhrase] = useState('');
  const [plan, setPlan] = useState<SafetyPlan | null>(null);
  const [result, setResult] = useState<SafetyAction | null>(null);
  const [simPlan, setSimPlan] = useState<SimulationClosePlan | null>(null);
  const [simResult, setSimResult] = useState<SimulationCloseResult | null>(null);
  const [config, setConfig] = useState(snapshot?.safety.limits);
  const { refreshSnapshot } = useEngine();
  const safety = snapshot?.safety;
  const ctx = safety?.context;
  const simulated = !!snapshot?.dry_run;
  const global = target?.scope === 'ACCOUNT';
  const cancel = target?.scope === 'CANCEL';
  const custom = target?.scope === 'LEG' && !target.percent;
  const title = cancel ? 'Cancelar entradas propias' : global
    ? (simulated ? 'Cerrar cartera simulada' : 'Cerrar posiciones de la cuenta') :
    target ? `Cerrar ${target.symbol} / ${target.leg ?? 'ambas patas'} ${target.percent ? `${target.percent}%` : ''}` : 'Centro de emergencia';
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  async function run(label: string, action: (context: string) => Promise<unknown>) {
    if (running.current || !ctx || !online) return;
    running.current = true;
    setError('');
    setBusy(label);
    try {
      await action(ctx);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Verifica el estado en Binance antes de continuar.');
      setPlan(null);
      setSimPlan(null);
    } finally {
      await refreshSnapshot();
      running.current = false;
      setBusy('');
    }
  }

  function select(next: SafetyTarget | null) {
    setPlan(null);
    setResult(null);
    setSimPlan(null);
    setSimResult(null);
    setError('');
    setQty('');
    setPhrase('');
    onTarget(next);
  }

  return (
    <dialog ref={dialog} aria-labelledby="safety-title" onCancel={e => { e.preventDefault(); if (!running.current) dismiss(); }}
      className="m-auto max-h-[90dvh] w-[min(94vw,600px)] rounded-card border border-rule-2 bg-paper-2 text-sm text-ink backdrop:bg-black/60">
      <div className="sticky top-0 flex items-center justify-between gap-2 border-b border-rule bg-paper-2 p-4">
        <div><h2 id="safety-title" className="text-base font-medium">{title}</h2>
          <p className="mt-1 text-xs text-accent">{snapshot ? snapshot.dry_run ? 'SIMULACIÓN / Cartera virtual' : `REAL / ${safety?.account}` : 'Sin cuenta verificada'}</p>
        </div>
        <button className="btn-quiet" aria-label="Cerrar diálogo" disabled={!!busy} onClick={dismiss}><X size={16} /></button>
      </div>
      <div className="space-y-4 p-4">
        {!online && <p className="text-accent">{simulated ? 'Motor desconectado. No se puede operar la cartera simulada sin confirmar el estado.' : 'Motor desconectado. Gestiona la exposición directamente en Binance.'}</p>}
        {busy && <p role="status" className="text-cool">{busy}…</p>}
        {error && <p role="alert" className="text-bad">{error}</p>}
        <fieldset disabled={!!busy || !online} className="min-w-0 space-y-4">
          {safety && !target && <>
            <div className="flex flex-wrap gap-2">
              {(['entries', 'automation'] as const).map(control => (
                <button className="btn-quiet" key={control} onClick={() => run('Actualizando', c => engineApi.pause(control, !safety[control], c))}>
                  {safety[control] ? 'Reanudar' : 'Pausar'} {control === 'entries' ? 'entradas' : 'automatizaciones compatibles'}
                </button>
              ))}
            </div>
            <p className="text-xs leading-relaxed text-muted">Pausar entradas conserva las órdenes existentes. La pausa de automatizaciones suspende Vigilante, trailing, descarga y rearme. Se mantienen las órdenes en Binance, el seguimiento de protección, Auto-TP y el desmonte activo.</p>
            <p className="text-xs text-muted">El riesgo estimado cubre los planes gestionados hasta el gatillo, sin comisiones ni deslizamiento. Una raya indica datos sin confirmar.</p>
            <div className="space-y-2 border-y border-rule py-3">
              {snapshot.positions.map(p => <div key={p.symbol} className="flex flex-wrap items-center gap-2">
                <span className="measured mr-auto">{p.symbol}</span>
                {[p.long, p.short].map(l => l && <button key={l.side} className="btn-quiet"
                  onClick={() => select({scope:'LEG', symbol:p.symbol, leg:l.side, percent:100})}>Cerrar {l.side}</button>)}
                {p.long && p.short && <button className="btn-quiet" onClick={() => select({scope:'SYMBOL', symbol:p.symbol})}>Ambas</button>}
              </div>)}
              {snapshot.dry_run && <p className="text-xs text-muted">Cartera virtual: los cierres se ejecutan en la cartera simulada local y nunca envían órdenes reales a Binance.</p>}
              <div className="flex flex-wrap gap-2">
                {!snapshot.dry_run && (
                  <>
                    <button className="btn-quiet" onClick={() => select({scope:'CANCEL'})}>Cancelar entradas pendientes</button>
                    <button className="btn-danger" onClick={() => select({scope:'ACCOUNT'})}>Cerrar toda la cuenta</button>
                  </>
                )}
                {snapshot.dry_run && (
                  <button className="btn-danger" disabled={!snapshot.positions.length}
                    onClick={() => select({scope:'ACCOUNT'})}>Cerrar cartera simulada</button>
                )}
              </div>
            </div>
            <details>
              <summary className="cursor-pointer">Límites de entrada y sesión / {safety.account}</summary>
              <p className="my-3 text-xs text-muted">Vacío significa sin límite. Los cambios se aplican a futuras entradas de esta cuenta y modo. Los límites de sesión bloquean nuevas entradas (y recompras si se alcanza la pérdida máxima), nunca los cierres.</p>
              {config && (Object.keys(limits) as (keyof RiskLimits)[]).map(key => (
                <label key={key} className="mb-2 flex items-center justify-between gap-2 text-xs">{limits[key]}
                  <input className="console-input measured w-32 p-2" type="text" inputMode="decimal" placeholder="Sin límite"
                    value={config[key] ?? ''} onChange={e => setConfig({...config, [key]: e.target.value.replace(',', '.') || null})} />
                </label>
              ))}
              <button className="btn-primary" onClick={() => config && run('Guardando límites', c => engineApi.limits(config, c))}>Guardar límites</button>
            </details>
          </>}
          {target && !result && (simulated ? <>
            {custom && !simPlan && !simResult && <label className="flex flex-wrap items-center justify-between gap-2">Cantidad del activo
              <input inputMode="decimal" className="console-input measured p-2" value={qty}
                onChange={e => setQty(e.target.value.replace(',', '.'))} /></label>}
            {simResult ? <>
              <p role="status" className="text-ok">{simResult.message}</p>
              {simResult.rows.map(row => <div key={`${row.symbol}-${row.leg}`} className="space-y-1 border-y border-rule py-2 text-xs">
                <p><strong className="measured text-ink">{row.symbol}</strong> {row.leg} · cierre {row.close} / restante {row.after}</p>
                <p className="text-muted">{row.message}</p>
              </div>)}
              <button type="button" className="btn-quiet ml-2" onClick={() => select(null)}>Volver</button>
            </> : !simPlan ? (
              <button type="button" className="btn-primary" disabled={custom && !(Number(qty) > 0)}
                onClick={() => run('Preparando cierre simulado', async c => setSimPlan(await engineApi.previewSimClose(custom ? {...target, quantity:qty} : target, c)))}>
                Preparar cierre simulado</button>
            ) : <>
              <p className="text-xs text-muted">Simulación / Propuesta válida durante {Math.max(0, Math.min(30, Math.floor((simPlan.expires_at-clock)/1000)))} s</p>
              {simPlan.rows.map(row => <div key={`${row.symbol}-${row.leg}`} className="space-y-1 border-y border-rule py-3 text-xs">
                <p><strong className="measured text-ink">{row.symbol}</strong> {row.leg}</p>
                <p>{row.leg}: {row.before} / Cerrar {row.close} @ {row.mark_price} / Restante {row.after}</p>
                <p className="text-muted">Promedio {row.average_price} · PnL neto estimado {amount(row.estimated_pnl, 4)} USDT · comisión de entrada proporcional {amount(row.entry_fee, 6)} · salida {amount(row.estimated_fee, 6)} USDT.</p>
              </div>)}
              <p className="text-xs text-muted">PnL total estimado: {amount(simPlan.total_estimated_pnl, 4)} USDT.</p>
              <p className="text-accent">Si cambia el precio o la posición, prepara otro cierre. No envía órdenes reales a Binance.</p>
              <button type="button" className="btn-danger" disabled={!clock || clock >= simPlan.expires_at}
                onClick={() => run('Ejecutando cierre simulado', async c => {
                  const response = await engineApi.executeSimClose(simPlan.plan_id, c);
                  if (response.status !== 'VERIFIED' || !Array.isArray(response.rows)
                      || response.rows.length !== simPlan.rows.length || simPlan.rows.some((expected, index) => {
                        const row = response.rows[index];
                        return row?.symbol !== expected.symbol || row.leg !== expected.leg ||
                          row.close !== expected.close || row.after !== expected.after || row.realized_pnl !== expected.estimated_pnl;
                      })) throw new Error('Cierre sin verificar. Revisa la cartera antes de repetir.');
                  setSimResult(response);
                  setSimPlan(null);
                })}>Confirmar cierre simulado {target.leg ?? target.symbol ?? 'cartera'}</button>
              {clock >= simPlan.expires_at && <button type="button" className="btn-quiet" onClick={() => setSimPlan(null)}>Renovar propuesta</button>}
              <button type="button" className="btn-quiet ml-2" onClick={() => select(null)}>Volver</button>
            </>}
          </> : <>
            {custom && !plan && <label className="flex flex-wrap items-center justify-between gap-2">Cantidad del activo
              <input inputMode="decimal" className="console-input measured p-2" value={qty}
                onChange={e => setQty(e.target.value.replace(',', '.'))} /></label>}
            {!plan ? <button className="btn-primary" disabled={custom && !(Number(qty) > 0)}
              onClick={() => run('Preparando', async c => setPlan(await engineApi.safetyPreview(custom ? {...target, quantity:qty} : target, c)))}>
              Preparar y verificar en Binance</button> : <>
              <p className="text-xs text-muted">Modo {plan.mode} / Propuesta válida durante {Math.max(0, Math.min(30, Math.floor((plan.expires_at-clock)/1000)))} s</p>
              {!!plan.untouched.length && <p className="text-accent">Otros símbolos con órdenes abiertas que se conservarán: {plan.untouched.join(', ')}.</p>}
              {!!plan.pending_symbols?.length && <p className="text-accent">Entradas sin confirmar: {plan.pending_symbols.join(', ')}. Pueden ejecutarse después del cierre. Verifica sus identificadores en Binance.</p>}
              {plan.rows.map(row => <div key={row.symbol} className="space-y-1 border-y border-rule py-3 text-xs">
                <span className="measured text-sm">{row.symbol}</span>
                {Object.entries(row.before).map(([side, leg]) => <p key={side}>{side}: {leg.qty} / Cerrar {row.close[side] ?? '0'} / Restante {row.after[side]}</p>)}
                {!!Object.keys(row.close).length && <p className="text-muted">{plan.costs[row.symbol]
                  ? `Estimación a las ${new Date(plan.costs[row.symbol]!.time).toLocaleTimeString()}: comisión ${value(plan.costs[row.symbol]!.fee)} USDT y deslizamiento frente a la mejor oferta ${value(plan.costs[row.symbol]!.slippage)} USDT.`
                  : 'Comisión y deslizamiento sin estimación fiable.'}</p>}
                {!!row.cancel.length && <p>Cancelar órdenes propias: {row.cancel.join(', ')}</p>}
                {!!row.cleanup.length && <p>Retirar solo si no queda posición: {row.cleanup.join(', ')}</p>}
                {row.covered != null && <p className="text-accent">Cobertura {row.covered} a {row.trigger}. Si queda exposición, comprueba y ajusta la cantidad en Binance. Puede superar la posición restante.</p>}
                {(row.tp || row.hedge) && <p className="text-accent">Revisar TP y desmonte tras la reducción.</p>}
                {!!row.external.length && <p className="text-accent">Se conservan órdenes externas: {row.external.join(', ')}. Pueden generar exposición.</p>}
              </div>)}
              <p className="text-accent">{cancel ? 'Una orden puede ejecutarse durante la cancelación.' : 'Cierre a mercado con comisiones y posible deslizamiento. Cerrar una sola pata puede aumentar la exposición neta.'}</p>
              {global && <label className="block text-xs">Se pausarán nuevas entradas y se cancelarán las entradas propias indicadas. Las órdenes externas pueden reabrir posiciones. Escribe <strong>{plan.phrase}</strong>
                <input className="console-input mt-2 w-full p-2" autoComplete="off" value={phrase} onChange={e => setPhrase(e.target.value)} /></label>}
              <button className="btn-danger" disabled={!clock || clock >= plan.expires_at || (global && phrase !== plan.phrase)}
                onClick={() => run('Ejecutando y verificando', async c => {
                  setResult(await engineApi.safetyExecute(plan.plan_id, global ? phrase : 'CONFIRMAR', c));
                  setPlan(null);
                })}>{cancel ? 'Confirmar cancelación' : `Confirmar cierre real ${target.leg ?? target.symbol ?? 'global'}`}</button>
              {clock >= plan.expires_at && <button className="btn-quiet" onClick={() => { setPhrase(''); setPlan(null); }}>Renovar propuesta</button>}
            </>}
            <button className="btn-quiet ml-2" onClick={() => select(null)}>Volver</button>
          </>)}
          {(result ? [result] : target ? [] : safety?.actions ?? []).map(a => (
            <div key={a.id} className="space-y-2 break-words border-t border-rule pt-3 text-xs">
              <p className={pending(a) ? 'text-accent' : 'text-ink'}>{labels[a.status]} / {new Date(a.updated_at).toLocaleString()}</p>
              {!!a.outstanding?.length && <p className="text-accent">Posiciones u órdenes aún abiertas: {a.outstanding.join(', ')}</p>}
              {!!a.pending_symbols?.length && <p className="text-accent">Entradas por reconciliar: {a.pending_symbols.join(', ')}. Verifica Binance antes de continuar.</p>}
              {a.rows.map(r => <div key={r.symbol}>
                <p>{r.symbol}: {r.message}</p>
                {r.required_qty && <p>Revisar cobertura para {r.required_qty} a {r.trigger}. Verifica recompras y TP antes de continuar.</p>}
                {Object.entries(r.sent ?? {}).map(([side, i]) => <p key={side}>{side}: {i.status ?? 'Sin confirmar'} / Ejecutado {i.filled ?? '—'} / ID {i.id}</p>)}
                {Object.entries(r.remaining ?? {}).map(([side, q]) => <p key={side}>Restante {side}: {q}</p>)}
                {!!r.orders_left?.length && <p>Órdenes abiertas: {r.orders_left.join(', ')}</p>}
              </div>)}
              {pending(a) && a.rows.some(r => r.required_qty) && <p className="text-accent">
                Al reconciliar, el motor podrá adoptar la única cobertura compatible que hayas ajustado en Binance. Las recompras y el trailing quedarán desactivados.
              </p>}
              {pending(a) && a.status !== 'EXECUTING' && <button className="btn-quiet" onClick={() => run('Verificando', async c => setResult(await engineApi.recheck(a.id, c)))}>
                Reconciliar y retirar órdenes propias si ya no hay posición</button>}
            </div>
          ))}
        </fieldset>
      </div>
    </dialog>
  );
}
