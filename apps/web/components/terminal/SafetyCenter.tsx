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
  equity_loss: 'Pérdida máxima de patrimonio (USDT)',
  daily_trades: 'Entradas máximas por sesión', balance_reserve: 'Reserva mínima de saldo (USDT)',
};
type Props = {
  target: SafetyTarget | null;
  onTarget: (v: SafetyTarget | null) => void;
  clock: number;
  compact?: boolean;
  inline?: boolean;
  externalOpen?: boolean;
  onExternalOpenChange?: (open: boolean) => void;
};

const pending = (a: SafetyAction) => ['REVIEW', 'PARTIAL', 'EXECUTING'].includes(a.status);
const value = (v?: string | number | null) => v == null ? '—' :
  Number(v).toLocaleString('es-ES', { maximumFractionDigits: 8 });

export function useSafetyAlerts(clock: number) {
  const { snapshot, engineOnline } = useEngine();
  const safety = snapshot?.safety;
  const age = snapshot?.as_of && clock ? Math.max(0, Math.floor((clock - snapshot.as_of) / 1000)) : null;
  const fresh = !!(engineOnline && snapshot?.fresh && age !== null && age < 12);
  const reviews = safety?.actions.filter(pending).length ?? 0;
  const residualSymbols = Array.from(new Set(
    (safety?.actions ?? [])
      .filter(pending)
      .flatMap(a => a.rows.filter(r => r.required_qty != null || r.residual != null).map(r => r.symbol))
  ));
  const hasAlerts = !fresh || !!safety?.entries || !!safety?.automation || residualSymbols.length > 0 || reviews > 0;
  return { snapshot, engineOnline, safety, age, fresh, reviews, residualSymbols, hasAlerts };
}

export function SafetyAlertsBanner({ clock, onOpen }: { clock: number; onOpen: () => void }) {
  const { snapshot, safety, fresh, reviews, residualSymbols, hasAlerts } = useSafetyAlerts(clock);
  if (!hasAlerts) return null;
  return (
    <div className="space-y-1 text-xs">
      {!fresh && (
        <p role="alert" className="text-accent">
          Datos sin verificar. Entradas bloqueadas. {snapshot?.dry_run ? 'Revisa la cartera simulada.' : 'Comprueba posiciones y órdenes en Binance.'}
        </p>
      )}
      {safety?.entries && <p className="text-accent">Nuevas entradas pausadas.</p>}
      {safety?.automation && <p className="text-accent">Vigilante, trailing, descarga y rearme en pausa.</p>}
      {!!residualSymbols.length && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-chip border border-accent bg-accent-soft px-2.5 py-1 text-accent">
          <span>Cobertura residual pendiente de verificación en Binance: <strong className="measured">{residualSymbols.join(', ')}</strong>.</span>
          <button type="button" className="underline cursor-pointer" onClick={onOpen}>Abrir asistente residual</button>
        </div>
      )}
      {!!reviews && !residualSymbols.length && (
        <button type="button" className="text-accent underline cursor-pointer" onClick={onOpen}>
          {reviews} acciones pendientes de revisión
        </button>
      )}
    </div>
  );
}

export function SafetyCenter(props: Props) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = props.externalOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    props.onExternalOpenChange?.(next);
  };
  const { snapshot, engineOnline, safety, age, fresh, reviews, residualSymbols } = useSafetyAlerts(props.clock);

  if (props.inline) {
    return (
      <>
        <button
          type="button"
          className="btn-danger min-h-7 px-2.5 text-xs shrink-0"
          onClick={() => setOpen(true)}
          title="Centro de emergencia, cierre protegido y límites de cuenta"
        >
          <ShieldAlert size={14} aria-hidden="true" />
          <span>Emergencia y límites</span>
          {reviews > 0 && (
            <span className="measured px-1 rounded-chip bg-bad text-accent-ink text-[10px] leading-4">
              {reviews}
            </span>
          )}
        </button>
        {(open || props.target) && (
          <SafetyDialog
            key={safety?.context}
            {...props}
            snapshot={snapshot}
            online={engineOnline}
            dismiss={() => { setOpen(false); props.onTarget(null); }}
          />
        )}
      </>
    );
  }

  return (
    <section className={props.compact
      ? 'border-b border-rule bg-paper-3 px-3 py-1.5 text-xs shrink-0'
      : 'console-panel sticky top-14 z-[100] px-3 py-2 text-xs'}
    >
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
      {!!residualSymbols.length && (
        <div role="alert" className="mt-1.5 flex flex-wrap items-center gap-2 rounded-chip border border-accent bg-accent-soft px-2.5 py-1.5 text-accent">
          <span>Cobertura residual pendiente de verificación en Binance: <strong className="measured">{residualSymbols.join(', ')}</strong>.</span>
          <button type="button" className="underline cursor-pointer" onClick={() => setOpen(true)}>Abrir asistente residual</button>
        </div>
      )}
      {!!reviews && !residualSymbols.length && <button className="pt-1 text-accent underline" onClick={() => setOpen(true)}>{reviews} acciones pendientes de revisión</button>}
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
  const [equityPhrase, setEquityPhrase] = useState('');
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
              <p className="my-3 text-xs text-accent">El límite de patrimonio es independiente del de billetera. En modo real exige línea base explícita, modo single-asset USDT y descuenta únicamente transferencias USDT verificables en Binance; ante flujos no clasificables o datos incompletos bloquea entradas y rearmes. Las órdenes ya enviadas pueden ejecutarse.</p>
              {config && (Object.keys(limits) as (keyof RiskLimits)[]).map(key => (
                <label key={key} className="mb-2 flex items-center justify-between gap-2 text-xs">{limits[key]}
                  <input className="console-input measured w-32 p-2" type="text" inputMode="decimal" placeholder="Sin límite"
                    value={config[key] ?? ''} onChange={e => setConfig({...config, [key]: e.target.value.replace(',', '.') || null})} />
                </label>
              ))}
              <button className="btn-primary" onClick={() => config && run('Guardando límites', c => engineApi.limits(config, c))}>Guardar límites</button>
              {safety.limits.equity_loss != null && (
                <div className="mt-3 space-y-2 border-t border-rule pt-3 text-xs">
                  <p>Patrimonio: {safety.equity_loss?.status === 'verified'
                    ? (simulated ? 'verificado en cartera simulada' : 'verificado en Binance (USDT single-asset)') : 'sin verificar'}.</p>
                  {safety.equity_loss?.reason && <p role="alert" className="text-accent">{safety.equity_loss.reason}</p>}
                  {safety.equity_loss?.status === 'verified' && <>
                    <p>Base inicial: {value(safety.equity_loss.baseline_equity)} USDT
                      {!simulated && safety.equity_loss.net_external_flow != null && ` · Flujos TRANSFER USDT: ${value(safety.equity_loss.net_external_flow)} USDT · Base ajustada: ${value(safety.equity_loss.adjusted_baseline)} USDT`}
                      {' '} / Actual: {value(safety.equity_loss.current_equity)} USDT</p>
                    <p>Pérdida: {value(safety.equity_loss.loss)} USDT / Límite: {value(safety.limits.equity_loss)} USDT</p>
                  </>}
                  <p className="text-muted">Fijar o reiniciar la base cambia el punto de referencia de la pérdida en este instante y descarta propuestas pendientes. Escribe INICIAR EQUITY para confirmar.</p>
                  <label className="block">Confirmar base de patrimonio
                    <input className="console-input measured ml-2 p-2" value={equityPhrase}
                      onChange={e => setEquityPhrase(e.target.value)} autoComplete="off" />
                  </label>
                  <button type="button" className="btn-quiet" disabled={equityPhrase !== 'INICIAR EQUITY' || !snapshot.fresh}
                    onClick={() => run(simulated ? 'Fijando base simulada' : 'Fijando base real', async c => {
                      await engineApi.startEquityBaseline(equityPhrase, c);
                      setEquityPhrase('');
                    })}>{simulated ? 'Fijar base simulada de patrimonio' : 'Fijar base real de patrimonio'}</button>
                </div>
              )}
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
                {!!Object.keys(row.close).length && <div className="space-y-1 rounded border border-rule p-2 text-accent">
                  <p className="font-medium">Asistente de cobertura residual / antes del cierre</p>
                  <p>Posición restante prevista: {Object.entries(row.after).map(([side, qty]) => `${side}: ${qty}`).join(' · ') || 'Sin datos'}.</p>
                  <p>Cantidad de cobertura registrada: {row.covered ?? 'Sin datos'} · Gatillo registrado: {row.trigger ?? 'Sin datos'}.</p>
                  {row.residual?.observed_algo ? (
                    <p className="text-ink-2">Orden condicional observada en Binance: #{row.residual.observed_algo.algo_id ?? '—'} · cantidad {row.residual.observed_algo.quantity ?? 'Sin datos'} · gatillo {row.residual.observed_algo.trigger_price ?? 'Sin datos'} ({row.residual.observed_algo.working_type ?? '—'}).</p>
                  ) : row.residual ? (
                    <p>Orden condicional de cobertura no confirmada en la lectura de órdenes abiertas de Binance.</p>
                  ) : null}
                  {row.residual?.excess_qty && (
                    <p>Exceso estimado frente al remanente ({row.residual.excess_source === 'observed' ? 'según orden observada' : 'según plan registrado'}): <strong className="measured">{row.residual.excess_qty}</strong>.</p>
                  )}
                  {!!row.residual?.open_rebuys.length && <p>Recompras abiertas asociadas: {row.residual.open_rebuys.join(', ')}.</p>}
                  {row.residual?.open_tp && <p>Auto-TP abierto asociado: #{row.residual.open_tp}.</p>}
                  <p>Estos datos no confirman una orden activa ni su correspondencia con una pata. Si queda exposición, comprueba posición, cobertura, TP y órdenes en Binance; la cobertura registrada puede superar el remanente.</p>
                  <p>No hay sustitución atómica garantizada. No retires la protección original sin verificar la situación en Binance. Este asistente no ajusta ni reactiva protección.</p>
                </div>}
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
                {pending(a) && (r.required_qty != null || r.residual != null || Object.keys(r.remaining ?? {}).length > 0) && <div className="my-2 space-y-1.5 rounded border border-rule p-2.5 text-accent">
                  <p className="font-medium">Asistente de cobertura residual / después del cierre</p>
                  <p>Estado: {labels[a.status]}. No se considera verificada la protección por mostrar estos datos.{r.residual?.checked_at ? ` Última verificación: ${new Date(r.residual.checked_at).toLocaleTimeString()}.` : ''}</p>
                  <p>Cantidad requerida informada por el motor: {r.required_qty ?? r.residual?.required_qty ?? 'Sin datos'} · Gatillo registrado: {r.trigger ?? r.residual?.registered_trigger ?? 'Sin datos'}.</p>
                  {r.residual?.observed_algo ? (
                    <p className="text-ink-2">Cobertura observada en Binance: #{r.residual.observed_algo.algo_id ?? '—'} · cantidad {r.residual.observed_algo.quantity ?? 'Sin datos'} · gatillo {r.residual.observed_algo.trigger_price ?? 'Sin datos'} ({r.residual.observed_algo.working_type ?? '—'}).</p>
                  ) : r.residual ? (
                    <p>No se observó orden condicional activa en la última lectura de Binance.</p>
                  ) : null}
                  {r.residual?.excess_qty && (
                    <p>Exceso frente al remanente: <strong className="measured">{r.residual.excess_qty}</strong>. Revisa el riesgo de apertura contraria si se ejecuta.</p>
                  )}
                  {!!r.residual?.blockers.length && (
                    <ul className="list-disc pl-4 space-y-0.5 text-ink-2">
                      {r.residual.blockers.map(item => <li key={item}>{item}</li>)}
                    </ul>
                  )}
                  <ol className="list-decimal pl-4 space-y-0.5 text-muted">
                    <li>Comprueba en Binance la posición restante, la cobertura y las órdenes abiertas, incluidas recompras y TP.</li>
                    <li>Si ajustas la cobertura en Binance, confirma la nueva orden compatible antes de cancelar la anterior para no quedar sin stop ni duplicar exposición.</li>
                    <li>Si los datos no coinciden o faltan, mantén la revisión manual; luego pulsa Reconciliar para revalidar sin reenviar cierres.</li>
                  </ol>
                  <p>El asistente no ajusta ni reactiva protección. La reconciliación puede adoptar una única cobertura compatible solo si el motor verifica sus condiciones; no rearma recompras ni trailing.</p>
                </div>}
                {Object.entries(r.sent ?? {}).map(([side, i]) => <p key={side}>{side}: {i.status ?? 'Sin confirmar'} / Ejecutado {i.filled ?? '—'} / ID {i.id}</p>)}
                {Object.entries(r.remaining ?? {}).map(([side, q]) => <p key={side}>Restante {side}: {q}</p>)}
                {!!r.orders_left?.length && <p>Órdenes abiertas: {r.orders_left.join(', ')}</p>}
              </div>)}
              {pending(a) && a.rows.some(r => r.required_qty) && <p className="text-accent">
                Al reconciliar, el motor podrá adoptar la única cobertura compatible que hayas ajustado en Binance. Las recompras y el trailing quedarán desactivados.
              </p>}
              {pending(a) && a.status !== 'EXECUTING' && <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-quiet" onClick={() => run('Verificando', async c => setResult(await engineApi.recheck(a.id, c)))}>
                  Reconciliar y retirar órdenes propias si ya no hay posición</button>
                <button type="button" className="btn-quiet" onClick={() => run('Actualizando instantánea', async () => {})}>
                  Actualizar lectura</button>
              </div>}
            </div>
          ))}
        </fieldset>
      </div>
    </dialog>
  );
}
