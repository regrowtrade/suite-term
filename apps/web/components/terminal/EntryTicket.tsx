'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, type EngineSnapshot, type EntryEstimate, type EntryInputs, type EntryPlanPreview,
  type EntryPreferences, type EntryProfile } from '@/app/lib/engineClient';
import { Switch } from '@/components/ui/Switch';
import { TicketProfiles } from './TicketProfiles';
import { amount, planIssue, PlanRows, Totals } from './EntrySummary';

type Props = {
  symbol: string;
  livePrice: number | null;
  priceTime: number | null;
  pickedChartPrice: number | null;
  occupied: boolean;
  active: boolean;
  clock: number;
  snapshot: EngineSnapshot;
  publish: (plan: EntryEstimate | null) => void;
};

function Numeric({label, value, set, unit, disabled = false}: {
  label: string; value: string; set: (value: string) => void; unit: string; disabled?: boolean;
}) {
  return <label className="block min-w-0 text-muted">
    {label}
    <span className="relative mt-1 block">
      <input aria-label={label} autoComplete="off" placeholder="—" inputMode="decimal" value={value} disabled={disabled}
        onChange={e => set(e.target.value.replace(',', '.'))}
        className={`console-input measured w-full pl-2 ${unit === 'USDT' ? 'pr-12' : 'pr-6'}`} />
      <span className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none">{unit}</span>
    </span>
  </label>;
}

const decimal = (s: string) => /^(?:\d+\.?\d*|\.\d+)$/.test(s) && Number.isFinite(Number(s)) && Number(s) > 0;

function validatePlan(plan: EntryEstimate, inputs: EntryInputs) {
  if (plan.symbol !== inputs.symbol || plan.direction !== inputs.direction || plan.mode !== inputs.sizing_mode ||
      plan.order_type !== inputs.order_type || plan.working_type !== inputs.working_type ||
      plan.auto_protect !== inputs.auto_protect || plan.leverage !== inputs.leverage ||
      plan.trailing !== inputs.trailing || plan.unload !== inputs.unload || plan.num_recompras !== inputs.num_recompras ||
      plan.dist_pct !== inputs.dist_pct || plan.risk_pct !== inputs.risk_pct)
    throw Error('El motor devolvió otros parámetros. Revisa la boleta.');
  if (!plan.valid) throw Error(plan.errors.join(' ') || 'Revisa los niveles del plan.');
  if (!plan.summary || !plan.levels?.length || plan.levels.length !== inputs.num_recompras + 1 ||
      typeof plan.summary.over_target !== 'boolean' ||
      plan.levels[0].price !== plan.entry_price || plan.levels[0].qty !== plan.entry_qty ||
      ![plan.entry_qty, plan.total_qty, plan.balance, plan.entry_price, Number(plan.summary.margin),
        ...plan.levels.flatMap(l => [l.price, l.qty, l.notional]), plan.avg_price,
        Number(plan.summary.initial_margin), Number(plan.summary.target),
        ...(plan.auto_protect ? [plan.trigger_price, Number(plan.summary.risk)] : []),
        Number(plan.summary.gross)].every(n => Number.isFinite(n) && n > 0) ||
      (!plan.auto_protect && plan.summary.risk !== null))
    throw Error('El motor no confirmó todas las cantidades y el riesgo del plan.');
}

type Submit = (plan: EntryPlanPreview, now: number) => Promise<void>;

export function EntryTicket({symbol, livePrice, priceTime, pickedChartPrice, occupied, active, snapshot, clock, publish}: Props) {
  const { engineOnline, refreshSnapshot } = useEngine();
  const {config: cfg, safety} = snapshot;
  const [side, setSide] = useState<EntryInputs['direction']>('LONG');
  const [type, setType] = useState<EntryInputs['order_type']>('LIMIT');
  const [sizing, setSizing] = useState<EntryInputs['sizing_mode']>('by_trigger');
  const [entry, setEntry] = useState('');
  const [trigger, setTrigger] = useState('');
  const [margin, setMargin] = useState('');
  const [leverage, setLeverage] = useState('');
  const [risk, setRisk] = useState(String(cfg.risk_pct));
  const [distance, setDistance] = useState(String(cfg.dist_pct));
  const [count, setCount] = useState(cfg.num_recompras);
  const [working, setWorking] = useState(cfg.working_type);
  const [protect, setProtect] = useState(true);
  const [trailing, setTrailing] = useState(false);
  const [unload, setUnload] = useState(false);
  const [seeded, setSeeded] = useState(false);
  const [lastPick, setLastPick] = useState(pickedChartPrice);
  const [cycle, setCycle] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  if (!seeded && livePrice) {
    setSeeded(true);
    if (!entry) setEntry(String(livePrice));
  }
  if (lastPick !== pickedChartPrice) {
    setLastPick(pickedChartPrice);
    if (active && pickedChartPrice) {
      if (sizing === 'by_trigger') setTrigger(String(pickedChartPrice));
      else if (type === 'LIMIT') setEntry(String(pickedChartPrice));
    }
  }
  const base = type === 'LIMIT' ? Number(entry) : livePrice;
  const byTrigger = sizing === 'by_trigger';
  const validRisk = decimal(risk) && Number(risk) <= 50;
  const validDist = decimal(distance) && Number(distance) <= 50;
  const validLev = /^\d+$/.test(leverage) && Number(leverage) >= 1 && Number(leverage) <= 125;
  const prefs: EntryPreferences = {
    order_type:type, sizing_mode:sizing, risk_pct:Number(risk), leverage:Number(leverage), dist_pct:Number(distance),
    num_recompras:protect ? count : 0, working_type:working, trailing:protect && trailing, unload:protect && count > 0 && unload,
  };
  const inputs: EntryInputs = {
    ...prefs, symbol, direction:side, auto_protect:protect, entry_price:type === 'LIMIT' ? Number(entry) : null,
    ...(snapshot.dry_run ? { trailing: false, unload: false, working_type: 'CONTRACT_PRICE' as const } : {}),
    ...(byTrigger ? {trigger_price:Number(trigger)} : {margin_usdt:Number(margin)}),
  };
  const unavailable = !engineOnline || !snapshot.fresh || !snapshot.as_of || Math.abs(clock - snapshot.as_of) >= 12000
    ? 'Espera a que el motor confirme los datos de la cuenta.' : !livePrice ? 'Falta un precio reciente.' : '';
  const sessionBlocked = snapshot.session?.blocked?.length ? snapshot.session.blocked[0] : '';
  const blocked = safety.entries ? 'Las entradas están pausadas.' :
    sessionBlocked ? sessionBlocked :
    occupied ? 'El par ya tiene una posición, protección o entrada pendiente.' :
    snapshot.pending_entries.length || safety.actions.some(a => ['PARTIAL','EXECUTING','REVIEW'].includes(a.status))
      ? 'Resuelve las operaciones pendientes en Emergencia.' : '';
  const issue = type === 'LIMIT' && !decimal(entry) ? 'Indica un precio límite positivo.' :
    !validRisk ? 'El riesgo debe ser mayor que 0 y hasta 50 %.' :
    !validDist ? 'La distancia debe ser mayor que 0 y hasta 50 %. Revisa Auto-proteger.' :
    !validLev ? 'Indica un apalancamiento entero entre 1 y 125.' :
    byTrigger && !decimal(trigger) ? 'Indica el precio de referencia del gatillo.' :
    !byTrigger && !decimal(margin) ? 'Indica el margen inicial en USDT.' :
    byTrigger && base && (side === 'LONG' ? Number(trigger) >= base : Number(trigger) <= base)
      ? `El gatillo debe quedar ${side === 'LONG' ? 'por debajo' : 'por encima'} de la entrada.` : '';
  function apply(p: EntryProfile) {
    setType(p.order_type);
    setSizing(p.sizing_mode);
    setRisk(String(p.risk_pct));
    setDistance(String(p.dist_pct));
    setLeverage(String(p.leverage));
    setCount(p.num_recompras);
    setWorking(p.working_type);
    setProtect(true);
    setTrailing(p.trailing);
    setUnload(p.unload);
    setCycle(n => n + 1);
    setFeedback(`Perfil «${p.name}» aplicado. Revisa la boleta.`);
  }
  async function submit(plan: EntryPlanPreview, now: number) {
    if (sending.current || blocked || issue || unavailable || !active ||
        planIssue(plan, snapshot) || (type === 'MARKET' && livePrice !== plan.entry_price)) return;
    if (now >= plan.expires_at || !snapshot.as_of || Math.abs(now - snapshot.as_of) >= 12000 ||
        !priceTime || now - priceTime >= 10000 || priceTime > now + 1500) {
      setCycle(n => n + 1);
      setFeedback('La propuesta o los datos caducaron. Vuelve a revisar.');
      return;
    }
    if (!crypto.randomUUID) {
      setFeedback('Se requiere una conexión segura para identificar la solicitud.');
      setCycle(n => n + 1);
      return;
    }
    sending.current = true;
    setBusy(true);
    const id = crypto.randomUUID();
    try {
      const res = await engineApi.executeEntry({...inputs, request_id:id, plan_id:plan.plan_id}, safety.context);
      const order = res.order as { status?: string; executedQty?: string; orderId?: number; symbol?: string; clientOrderId?: string } | undefined;
      const simulated = res.simulation as { opened?: boolean } | undefined;
      if (res.dry_run === true && snapshot.dry_run && res.symbol === symbol && res.direction === side &&
          res.entry_qty === plan.entry_qty && simulated?.opened === true) {
        setFeedback(`Plan simulado para ${symbol}. Posición ${side} abierta en la cartera virtual.`);
      }
      else if (res.dry_run === false && !snapshot.dry_run && order?.status && order.orderId &&
          order.symbol === symbol && order.clientOrderId === id.replaceAll('-', ''))
        setFeedback(`${symbol} ${side}: ${order.status}. Ejecutado: ${order.executedQty ?? '—'} de ${plan.entry_qty}. Verifica posición y protección.`);
      else throw Error('Respuesta sin verificar.');
    } catch (e) {
      setFeedback(`${e instanceof Error ? e.message : 'Sin respuesta.'} ${snapshot.dry_run ? '' :
        `Verifica ${id.replaceAll('-', '')} en Binance antes de repetir.`}`);
    } finally {
      await refreshSnapshot();
      setCycle(n => n + 1);
      sending.current = false;
      setBusy(false);
    }
  }
  const ready = !unavailable && !issue && active;
  const key = JSON.stringify([inputs, cycle, blocked, safety.context, safety.limits, safety.automation]);
  return <fieldset hidden={!active} className="min-w-0 space-y-3" disabled={busy}
    onChange={() => setFeedback('')}>
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-sm shrink-0">Boleta <span className="measured ml-1">{symbol}</span></h2>
      <TicketProfiles current={validRisk && validDist && validLev && protect ? prefs : null} apply={apply}/>
    </div>
    <div className="ticket-options ticket-side" role="group" aria-label="Dirección">
      {(['LONG','SHORT'] as const).map(s => <button key={s} aria-pressed={side === s}
        onClick={() => { if (side !== s) { setSide(s); setTrigger(''); } }}>
        {s === 'LONG' ? <ArrowUpRight size={16}/> : <ArrowDownRight size={16}/>}
        {s === 'LONG' ? 'Long' : 'Short'}
      </button>)}
    </div>
    <div className="grid grid-cols-2 gap-2">
      <div className="ticket-options" role="group" aria-label="Tipo de orden">
        <button aria-pressed={type === 'LIMIT'} onClick={() => setType('LIMIT')}>Límite</button>
        <button aria-pressed={type === 'MARKET'} onClick={() => setType('MARKET')}>Mercado</button>
      </div>
      <div className="ticket-options" role="group" aria-label="Calcular por">
        <button aria-pressed={byTrigger} onClick={() => setSizing('by_trigger')}>Por gatillo</button>
        <button aria-pressed={!byTrigger} onClick={() => setSizing('by_size')}>Por margen</button>
      </div>
    </div>
    <div className="grid grid-cols-2 gap-2">
      {type === 'LIMIT' ? <Numeric label="Precio límite" value={entry} set={v => { setSeeded(true); setEntry(v); }} unit="USDT"/> :
        <div className="text-muted">Precio de mercado<div className="measured mt-1 py-2 text-ink">{amount(livePrice,12)}</div></div>}
      {byTrigger ? <Numeric label={protect ? 'Gatillo de cobertura' : 'Referencia de cálculo'} value={trigger} set={setTrigger} unit="USDT"/> :
        <Numeric label="Margen inicial" value={margin} set={setMargin} unit="USDT"/>}
      <div>{type === 'LIMIT' && <button disabled={!livePrice} className="text-cool cursor-pointer disabled:text-muted"
        onClick={() => setEntry(String(livePrice))}>Usar último precio</button>}</div>
      {byTrigger && <div className="flex gap-1">
        {[4,6,8,10].map(n => <button key={n} className="flex-1 rounded-chip border border-rule py-1 text-ink-2 cursor-pointer hover:border-muted"
          disabled={!base || base <= 0} onClick={() => base && setTrigger(String(Number((base * (1 + (side === 'LONG' ? -n : n) / 100)).toPrecision(12))))}>
          {side === 'LONG' ? '−' : '+'}{n}%</button>)}
      </div>}
    </div>
    <div className="grid grid-cols-2 gap-2">
      <Numeric label="Riesgo objetivo" value={risk} set={setRisk} unit="%"/>
      <Numeric label="Apalancamiento" value={leverage} set={setLeverage} unit="×"/>
    </div>
    <div className="border-t border-rule pt-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <Switch label="Auto-proteger" tone="cyan" checked={protect} onChange={enabled => {
          if (!enabled && !validDist) setDistance(String(cfg.dist_pct));
          setProtect(enabled);
        }}/>
        {protect && snapshot.dry_run && <span className="text-muted">Último precio</span>}
        {protect && !snapshot.dry_run && <select aria-label="Referencia del gatillo" value={working} className="console-input px-2"
          onChange={e => setWorking(e.target.value as EntryPreferences['working_type'])}>
          <option value="MARK_PRICE">Mark Price</option><option value="CONTRACT_PRICE">Last Price</option>
        </select>}
      </div>
      {protect ? <>
        <div className="grid grid-cols-2 gap-2">
          <div><div className="mb-1 text-muted">Recompras</div>
            <div className="ticket-options" aria-label="Número de recompras" role="group">
              {[0,1,2].map(n => <button key={n} aria-pressed={count === n} onClick={() => {
                setCount(n);
                if (!n) { setUnload(false); if (!validDist) setDistance(String(cfg.dist_pct)); }
              }}>{n}</button>)}
            </div>
          </div>
          <Numeric label="Distancia" value={distance} set={setDistance} unit="%" disabled={!count}/>
        </div>
        {snapshot.dry_run ? <p className="text-muted">En simulación, el gatillo cierra la posición. El trailing y la descarga del perfil quedan inactivos.</p> : <details>
          <summary className="cursor-pointer text-ink-2">Gestión de salida <span className="ml-1 text-cool">
            {trailing && 'Trailing'}{trailing && unload && ' / '}{unload && 'Descarga'}</span></summary>
          <div className="space-y-2 pt-3">
            <Switch label="Trailing asistido a 1,2R" tone="cyan" checked={trailing} onChange={setTrailing}/>
            {trailing && <p className="text-muted">Sin recompras ejecutadas, el motor propone una cobertura a +1R y sigue al mejor precio a 0,2R. Ajustas en Binance; al verificar se retiran TP y recompras.</p>}
            <div><Switch label="Descargar recompras en equilibrio" tone="cyan" checked={unload} onChange={setUnload} disabled={!count}/></div>
            {unload && <p className="text-muted">Descarga automática del exceso con costes estimados. Durante el rearme la cobertura puede superar la posición.</p>}
          </div>
        </details>}
      </> : <p role="alert" className="text-accent">Entrada sin cobertura, recompras ni TP automático. La pérdida puede superar el objetivo.</p>}
    </div>
    {feedback && <p role="status" className="text-accent break-words">{feedback}</p>}
    {busy ? <p role="status">Esperando confirmación del motor…</p> :
      ready ? <Estimate key={key} {...{inputs, snapshot, blocked, livePrice, publish, clock, submit}}
        recalculate={() => { setCycle(n => n + 1); setFeedback(''); }} /> :
      <div className="space-y-2 border-t border-rule pt-3">
        <p className="text-muted">{unavailable || issue}</p>
        {blocked && <p className="text-accent">{blocked}</p>}
        <button className="btn-primary w-full" disabled>Revisar {side}</button>
      </div>}
  </fieldset>;
}

function Estimate({inputs, snapshot, blocked, livePrice, publish, clock, submit, recalculate}: {
  inputs:EntryInputs; snapshot:EngineSnapshot; blocked:string; livePrice:number | null; publish:Props['publish'];
  clock:number; submit:Submit; recalculate:() => void;
}) {
  // Se remonta con cada cambio de parámetros; el precio en vivo no provoca peticiones por tick.
  const [draft] = useState(inputs);
  const [plan, setPlan] = useState<EntryEstimate | null>(null);
  const [review, setReview] = useState<EntryPlanPreview | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const lock = useRef(false);
  const ctx = snapshot.safety.context;
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await engineApi.estimateEntry(draft, ctx, controller.signal);
        if (controller.signal.aborted) return;
        validatePlan(result, draft);
        setPlan(result);
        publish(result);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'No se pudo estimar la entrada.');
      }
    }, 550);
    return () => { controller.abort(); clearTimeout(timer); publish(null); };
  }, [draft, ctx, publish]);

  async function prepare() {
    if (lock.current || blocked || !plan || planIssue(plan, snapshot)) return;
    lock.current = true;
    setLoading(true);
    setError('');
    try {
      const result = await engineApi.previewEntry(draft, ctx);
      validatePlan(result, draft);
      if (!result.plan_id || !Number.isFinite(result.expires_at) || result.expires_at <= Date.now())
        throw Error('La propuesta ya caducó.');
      setReview(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo revisar la entrada.');
    } finally {
      lock.current = false;
      setLoading(false);
    }
  }
  const warning = blocked || (plan && planIssue(plan, snapshot));
  return <div className="space-y-2.5 border-t border-rule pt-3">
    <div className="flex items-center justify-between">
      <span className="text-muted">{plan ? `Estimación / ${amount(plan.entry_qty,12)} ${plan.symbol.slice(0,-4)} a ${amount(plan.entry_price,12)}` :
        error ? 'Cálculo pendiente' : 'Calculando niveles…'}</span>
      <button aria-label="Recalcular plan" className="cursor-pointer p-1.5 text-cool" onClick={recalculate}><RefreshCw size={14}/></button>
    </div>
    {plan && <Totals plan={plan}/>}
    {plan?.summary?.over_target && <p className="text-bad">El redondeo del contrato supera el riesgo objetivo.</p>}
    {plan?.order_type === 'MARKET' && livePrice !== plan.entry_price &&
      <p className="text-accent">El último precio cambió. Al revisar se recalculará el plan.</p>}
    {error && <p role="alert" className="text-bad">{error}</p>}
    {warning && <p className="text-accent">{warning}</p>}
    <button className="btn-primary w-full" disabled={!plan || !!warning || loading} onClick={prepare}>
      {loading ? 'Verificando…' : `Revisar ${inputs.direction} / ${snapshot.dry_run ? 'Simulación' : 'Real'}`}
    </button>
    {review && <Review {...{snapshot, clock, livePrice, submit}} plan={review} close={() => setReview(null)}
      changed={JSON.stringify(plan?.levels) !== JSON.stringify(review.levels) || plan?.trigger_price !== review.trigger_price ||
        plan?.balance !== review.balance}/>}
  </div>;
}

function Review({plan, snapshot, livePrice, changed, clock, submit, close}: {
  plan: EntryPlanPreview; snapshot: EngineSnapshot; livePrice: number | null; changed: boolean; clock: number;
  submit: Submit; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [ack, setAck] = useState(false);
  const [invalidated, setInvalidated] = useState('');
  const left = Math.min(30, Math.max(0, Math.ceil((plan.expires_at - clock) / 1000)));
  const needsAck = changed || !plan.auto_protect || plan.summary?.over_target;
  const issue = invalidated || (!left ? 'La propuesta caducó. Vuelve a revisar.' :
    plan.order_type === 'MARKET' && livePrice !== plan.entry_price ? 'Cambió el precio de mercado. Vuelve a revisar.' :
    planIssue(plan, snapshot));
  if (issue && !invalidated) setInvalidated(issue);
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return <dialog ref={ref} aria-labelledby="review-title" className="ticket-dialog" onCancel={close}>
    <header>
      <div>
        <h2 id="review-title">{plan.symbol} / {plan.direction} / {plan.order_type} / {plan.leverage}×</h2>
        <p className={`mt-1 ${snapshot.dry_run ? 'text-accent' : 'text-bad'}`}>
          {snapshot.dry_run ? 'Simulación sin órdenes' : `Real / ${snapshot.safety.account}`} / {left} s
        </p>
      </div>
      <button className="btn-quiet" aria-label="Cerrar revisión" onClick={close}><X size={16}/></button>
    </header>
    <div className="space-y-3 px-4 pb-4 pt-1">
      {changed && <p className="mt-2 text-accent">Cambió el saldo o el plan desde la estimación inicial. Comprueba los importes.</p>}
      {snapshot.dry_run && <p className="text-accent">Entrada virtual inmediata al precio del plan{plan.order_type === 'LIMIT' ? ', sin esperar el cruce del límite' : ''}. {plan.auto_protect && 'Al alcanzar el gatillo se cierra la posición sin abrir otra pata.'}</p>}
      <PlanRows plan={plan} simulated={snapshot.dry_run}/>
      <Totals plan={plan}/>
      {plan.auto_protect ? <div className="space-y-1 text-muted">
        <p className="flex gap-1.5 items-center text-cool"><ShieldCheck size={15}/> Cobertura prevista por {plan.working_type === 'MARK_PRICE' ? 'Mark Price' : 'Last Price'}</p>
        {plan.trailing && <p>Trailing asistido: alerta a {amount(plan.entry_price + 1.2 * (plan.entry_price - plan.trigger_price))}. Ajuste manual.</p>}
        {plan.unload && <p>Descarga automática en equilibrio. Base a conservar: {plan.entry_qty}.</p>}
        <p>{!snapshot.dry_run && 'La cobertura puede superar la posición antes de completar las recompras. '}El riesgo al gatillo excluye comisiones, financiación y deslizamiento. La pérdida puede ser mayor.</p>
      </div> : <p className="text-bad">Sin cobertura, recompras ni TP automático. La pérdida no está limitada al objetivo.</p>}
      {!snapshot.dry_run && <p>Al confirmar, el motor solicitará {plan.leverage}× para {plan.symbol} y enviará la orden si supera los controles de riesgo.</p>}
      {plan.summary?.over_target && <p className="text-bad">El riesgo al gatillo supera el objetivo por el redondeo del contrato.</p>}
      {needsAck && <label className="flex items-center gap-2"><input type="checkbox" checked={ack}
        onChange={e => setAck(e.target.checked)}/>He revisado {plan.auto_protect ? 'los niveles y el riesgo al gatillo' : 'la entrada sin cobertura'}.</label>}
      {issue && <p role="alert" className="text-accent">{issue}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button className="btn-quiet" onClick={close}>Volver</button>
        <button className={snapshot.dry_run ? 'btn-primary' : 'btn-danger'}
          disabled={!!issue || (needsAck && !ack)} onClick={() => submit(plan, Date.now())}>
          {snapshot.dry_run ? 'Confirmar simulación' : `Enviar ${plan.direction} a Binance`}
        </button>
      </div>
    </div>
  </dialog>;
}
