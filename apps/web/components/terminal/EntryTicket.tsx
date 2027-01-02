'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import {
  engineApi,
  normalizeProfileRisk,
  type EngineSnapshot,
  type EntryEstimate,
  type EntryInputs,
  type EntryPlanPreview,
  type EntryPreferences,
  type EntryProfile,
  type PositionGroup,
  type SafetyTarget,
} from '@/app/lib/engineClient';
import type { WorkspaceTab } from './LivePositionsPanel';
import {
  formatCurrency,
  formatPercentage,
  formatPnL,
  parseUserDecimal,
  useNumberLocale,
} from '@/app/lib/financialFormatters';
import { Switch } from '@/components/ui/Switch';
import { TicketProfiles } from './TicketProfiles';
import { amount, planIssue, PlanRows, Totals } from './EntrySummary';
import { positionStats, type ChartDraft } from './chartPosition';

type Props = {
  symbol: string;
  livePrice: number | null;
  priceTime: number | null;
  pickedChartPrice: number | null;
  chartDraft: ChartDraft | null;
  clearChartDraft: () => void;
  occupied: boolean;
  active: boolean;
  clock: number;
  snapshot: EngineSnapshot;
  position?: PositionGroup | null;
  onSwitchTab?: (tab: WorkspaceTab) => void;
  onCloseTarget?: (target: SafetyTarget) => void;
  onManual?: () => void;
  publish: (plan: EntryEstimate | null) => void;
};

function Numeric({ label, value, set, unit, disabled = false }: {
  label: string; value: string; set: (value: string) => void; unit: string; disabled?: boolean;
}) {
  return (
    <label className="block min-w-0 text-muted">
      {label}
      <span className="relative mt-1 block">
        <input
          aria-label={label}
          autoComplete="off"
          placeholder="—"
          inputMode="decimal"
          value={value}
          disabled={disabled}
          onChange={(e) => set(e.target.value)}
          className={`console-input measured w-full pl-2 ${unit.length >= 3 ? 'pr-12' : 'pr-6'}`}
        />
        <span className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-[11px]">{unit}</span>
      </span>
    </label>
  );
}

function validatePlan(plan: EntryEstimate, inputs: EntryInputs) {
  const riskMatches = inputs.risk_unit === 'USDT' || inputs.risk_usdt != null
    ? plan.risk_usdt != null && inputs.risk_usdt != null && Math.abs(plan.risk_usdt - inputs.risk_usdt) < 1e-6
    : inputs.risk_pct != null && Math.abs(plan.risk_pct - inputs.risk_pct) < 1e-6;
  if (
    plan.symbol !== inputs.symbol || plan.direction !== inputs.direction || plan.mode !== inputs.sizing_mode ||
    plan.order_type !== inputs.order_type || plan.working_type !== inputs.working_type ||
    plan.auto_protect !== inputs.auto_protect || plan.leverage !== inputs.leverage ||
    plan.trailing !== inputs.trailing || plan.unload !== inputs.unload || plan.num_recompras !== inputs.num_recompras ||
    plan.dist_pct !== inputs.dist_pct || !riskMatches
  ) {
    throw Error('El motor devolvió otros parámetros. Revisa la boleta.');
  }
  if (!plan.valid) throw Error(plan.errors.join(' ') || 'Revisa los niveles del plan.');
  if (
    !plan.summary || !plan.levels?.length || plan.levels.length !== inputs.num_recompras + 1 ||
    typeof plan.summary.over_target !== 'boolean' ||
    plan.levels[0].price !== plan.entry_price || plan.levels[0].qty !== plan.entry_qty ||
    ![
      plan.entry_qty, plan.total_qty, plan.balance, plan.entry_price, Number(plan.summary.margin),
      ...plan.levels.flatMap((l) => [l.price, l.qty, l.notional]), plan.avg_price,
      Number(plan.summary.initial_margin), Number(plan.summary.target),
      ...(plan.auto_protect ? [plan.trigger_price, Number(plan.summary.risk)] : []),
      Number(plan.summary.gross),
    ].every((n) => Number.isFinite(n) && n > 0) ||
    (!plan.auto_protect && plan.summary.risk !== null)
  ) {
    throw Error('El motor no confirmó todas las cantidades y el riesgo del plan.');
  }
}

type Submit = (plan: EntryPlanPreview, now: number) => Promise<void>;

export function EntryTicket({
  symbol, livePrice, priceTime, pickedChartPrice, chartDraft, clearChartDraft, occupied, active, snapshot, clock, position, onSwitchTab, onCloseTarget, onManual, publish,
}: Props) {
  const { engineOnline, refreshSnapshot } = useEngine();
  const [localeMode] = useNumberLocale();
  const { config: cfg, safety } = snapshot;

  // Aplicar perfil predeterminado si existe en el catálogo al montar (sin inventar precios/gatillos ni convertir USDT a %).
  const defaultProfile = snapshot.profiles?.default_id
    ? snapshot.profiles.items.find((p) => p.id === snapshot.profiles?.default_id) ?? null
    : null;
  const defaultRisk = defaultProfile ? normalizeProfileRisk(defaultProfile) : null;

  const [appliedProfileId, setAppliedProfileId] = useState<string | null>(defaultProfile?.id ?? null);
  const [side, setSide] = useState<EntryInputs['direction']>('LONG');
  const [type, setType] = useState<EntryInputs['order_type']>(defaultProfile?.order_type ?? 'LIMIT');
  const [sizing, setSizing] = useState<EntryInputs['sizing_mode']>(defaultProfile?.sizing_mode ?? 'by_trigger');
  const [entry, setEntry] = useState('');
  const [trigger, setTrigger] = useState('');
  const [margin, setMargin] = useState('');
  const [leverage, setLeverage] = useState(defaultProfile ? String(defaultProfile.leverage) : '');
  const [riskUnit, setRiskUnit] = useState<'pct' | 'usdt'>(defaultRisk?.risk_unit === 'USDT' ? 'usdt' : 'pct');
  const [risk, setRisk] = useState(
    defaultRisk?.risk_unit === 'PERCENT' ? String(defaultRisk.risk_value) : String(cfg.risk_pct),
  );
  const [riskUsdt, setRiskUsdt] = useState(
    defaultRisk?.risk_unit === 'USDT' ? String(defaultRisk.risk_value) : '25',
  );
  const [distance, setDistance] = useState(String(defaultProfile?.dist_pct ?? cfg.dist_pct));
  const [count, setCount] = useState(defaultProfile?.num_recompras ?? cfg.num_recompras);
  const [working, setWorking] = useState(defaultProfile?.working_type ?? cfg.working_type);
  const [protect, setProtect] = useState(true);
  const [trailing, setTrailing] = useState(defaultProfile?.trailing ?? false);
  const [unload, setUnload] = useState(defaultProfile?.unload ?? false);
  const [tolEnabled, setTolEnabled] = useState(false);
  const [tolBps, setTolBps] = useState('20');
  const [seeded, setSeeded] = useState(false);
  const [lastSymbol, setLastSymbol] = useState(symbol);
  const [lastPick, setLastPick] = useState(pickedChartPrice);
  const [cycle, setCycle] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [submitState, setSubmitState] = useState<'idle' | 'confirmed' | 'uncertain'>('idle');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [lastDraft,setLastDraft] = useState<ChartDraft | null>(null);
  const [draftRejected,setDraftRejected] = useState(false);
  const fields = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (chartDraft) fields.current?.scrollTo({top:0});
  },[chartDraft]);

  // Al cambiar de símbolo: conservar parámetros operativos (incluida unidad USDT/%), limpiar precios, gatillos, propuestas y confirmaciones.
  if (lastSymbol !== symbol) {
    setLastSymbol(symbol);
    setEntry('');
    setTrigger('');
    setMargin('');
    setSeeded(false);
    setFeedback('');
    setCycle((n) => n + 1);
  }

  if (!seeded && livePrice) {
    setSeeded(true);
    if (!entry) setEntry(String(livePrice));
  }
  if (lastPick !== pickedChartPrice) {
    setLastPick(pickedChartPrice);
    if (active && pickedChartPrice && !chartDraft) {
      if (sizing === 'by_trigger') setTrigger(String(pickedChartPrice));
      else if (type === 'LIMIT') setEntry(String(pickedChartPrice));
    }
  }

  if (chartDraft !== lastDraft) {
    setLastDraft(chartDraft);
    const rejected = !!chartDraft && (busy || submitState === 'uncertain' || chartDraft.context!==safety.context || chartDraft.symbol!==symbol);
    setDraftRejected(rejected);
    if (chartDraft && !rejected && chartDraft.drawing.mode==='coverage') {
      const d = chartDraft.drawing;
      const decimal = (n:number) => n.toLocaleString(localeMode==='es'?'es-ES':'en-US',{useGrouping:false,maximumFractionDigits:14});
      setSeeded(true);
      setSide(d.kind==='long'?'LONG':'SHORT');
      setType('LIMIT');
      setSizing('by_trigger');
      setEntry(decimal(d.entry));
      setTrigger(decimal(d.stop));
      setRiskUnit('usdt');
      setRiskUsdt(decimal(chartDraft.riskUsdt));
      setLeverage(String(d.leverage));
      setCount(d.rebuys);
      setDistance(decimal(d.distance));
      setProtect(true);
      setTrailing(false);
      setUnload(false);
      setWorking(cfg.working_type);
      setAppliedProfileId(null);
      setCycle(n=>n+1);
      setFeedback('');
      setSubmitState('idle');
    }
  }

  const walletVerified = Boolean(engineOnline && snapshot.fresh && snapshot.account && Number.isFinite(snapshot.account.walletBalance) && snapshot.account.walletBalance > 0);
  const wallet = walletVerified ? snapshot.account!.walletBalance : 0;
  const parsedEntry = parseUserDecimal(entry, localeMode);
  const parsedTrigger = parseUserDecimal(trigger, localeMode);
  const parsedMargin = parseUserDecimal(margin, localeMode);
  const parsedRiskPct = parseUserDecimal(risk, localeMode);
  const parsedRiskUsdt = parseUserDecimal(riskUsdt, localeMode);
  const parsedDist = parseUserDecimal(distance, localeMode);
  const parsedTol = parseUserDecimal(tolBps, localeMode);

  const base = type === 'LIMIT' ? (parsedEntry.ok ? parsedEntry.value : null) : livePrice;
  const byTrigger = sizing === 'by_trigger';
  const validRiskPct = parsedRiskPct.ok && parsedRiskPct.value <= 50;
  const validRiskUsdt = parsedRiskUsdt.ok && (!walletVerified || parsedRiskUsdt.value <= wallet * 0.5);
  const validRisk = riskUnit === 'pct' ? validRiskPct : validRiskUsdt;
  const validDist = parsedDist.ok && parsedDist.value <= 50;
  const validLev = /^\d+$/.test(leverage) && Number(leverage) >= 1 && Number(leverage) <= 125;
  const useMarketTolerance = type === 'MARKET' && protect && tolEnabled;
  const validTol = !useMarketTolerance || (parsedTol.ok && parsedTol.value <= 100);

  const riskEquivalentText = riskUnit === 'usdt'
    ? !parsedRiskUsdt.ok
      ? parsedRiskUsdt.reason
      : !walletVerified
        ? 'Saldo sin verificar para calcular %'
        : `Equivale al ${formatPercentage((parsedRiskUsdt.value / wallet) * 100, { digits: 2, mode: localeMode })} de la cuenta`
    : !parsedRiskPct.ok
      ? parsedRiskPct.reason
      : !walletVerified
        ? 'Saldo sin verificar para calcular USDT'
        : `Equivale a ${formatCurrency((wallet * parsedRiskPct.value) / 100, { digits: 2, unit: 'USDT', mode: localeMode })}`;

  const prefs: EntryPreferences = {
    order_type: type,
    sizing_mode: sizing,
    risk_unit: riskUnit === 'usdt' ? 'USDT' : 'PERCENT',
    risk_value: riskUnit === 'usdt'
      ? (parsedRiskUsdt.ok ? parsedRiskUsdt.value : 0)
      : (parsedRiskPct.ok ? parsedRiskPct.value : 0),
    risk_pct: riskUnit === 'usdt' ? null : (parsedRiskPct.ok ? parsedRiskPct.value : 0),
    leverage: Number(leverage),
    dist_pct: parsedDist.ok ? parsedDist.value : 0,
    num_recompras: protect ? count : 0,
    working_type: working,
    trailing: protect && trailing,
    unload: protect && count > 0 && unload,
  };
  const inputs: EntryInputs = {
    ...prefs,
    symbol,
    direction: side,
    auto_protect: protect,
    entry_price: type === 'LIMIT' ? (parsedEntry.ok ? parsedEntry.value : null) : null,
    ...(riskUnit === 'usdt'
      ? { risk_usdt: parsedRiskUsdt.ok ? parsedRiskUsdt.value : null }
      : { risk_pct: parsedRiskPct.ok ? parsedRiskPct.value : null }),
    ...(useMarketTolerance && parsedTol.ok ? { market_tolerance_bps: parsedTol.value } : {}),
    ...(snapshot.dry_run ? { working_type: 'CONTRACT_PRICE' as const } : {}),
    ...(byTrigger
      ? { trigger_price: parsedTrigger.ok ? parsedTrigger.value : undefined }
      : sizing === 'by_notional'
        ? { notional_usdt: parsedMargin.ok ? parsedMargin.value : undefined }
        : { margin_usdt: parsedMargin.ok ? parsedMargin.value : undefined }),
  };

  const unavailable = !engineOnline || !snapshot.fresh || !snapshot.as_of || Math.abs(clock - snapshot.as_of) >= 12000
    ? 'Espera a que el motor confirme los datos de la cuenta.' : !livePrice ? 'Falta un precio reciente.' : '';
  const sessionBlocked = snapshot.session?.blocked?.length ? snapshot.session.blocked[0] : '';
  const blocked = safety.entries ? 'Las entradas están pausadas.' :
    sessionBlocked ? sessionBlocked :
    occupied ? 'El par ya tiene una posición, protección o entrada pendiente.' :
    snapshot.pending_entries.length || safety.actions.some((a) => ['PARTIAL', 'EXECUTING', 'REVIEW'].includes(a.status))
      ? 'Resuelve las operaciones pendientes en Emergencia.' : '';
  const issue = type === 'LIMIT' && !parsedEntry.ok ? (entry.trim() ? parsedEntry.reason : 'Indica un precio límite positivo.') :
    !validRisk ? (riskUnit === 'pct'
      ? (!parsedRiskPct.ok ? parsedRiskPct.reason : 'El riesgo debe ser mayor que 0 y hasta 50 %.')
      : (!parsedRiskUsdt.ok ? parsedRiskUsdt.reason : 'El riesgo en USDT debe ser positivo y no superar el 50 % del saldo.')) :
    !validDist ? (!parsedDist.ok ? parsedDist.reason : 'La distancia debe ser mayor que 0 y hasta 50 %. Revisa Auto-proteger.') :
    !validLev ? 'Indica un apalancamiento entero entre 1 y 125.' :
    !validTol ? 'La tolerancia previa MARKET debe ser mayor que 0 y hasta 100 bps.' :
    byTrigger && !parsedTrigger.ok ? (trigger.trim() ? parsedTrigger.reason : 'Indica el precio de referencia del gatillo.') :
    !byTrigger && !parsedMargin.ok ? (margin.trim() ? parsedMargin.reason : `Indica el ${sizing === 'by_notional' ? 'tamaño' : 'margen'} inicial en USDT.`) :
    byTrigger && base && parsedTrigger.ok && (side === 'LONG' ? parsedTrigger.value >= base : parsedTrigger.value <= base)
      ? `El gatillo debe quedar ${side === 'LONG' ? 'por debajo' : 'por encima'} de la entrada.` : '';

  function apply(p: EntryProfile) {
    const normalized = normalizeProfileRisk(p);
    setAppliedProfileId(p.id);
    setType(p.order_type);
    setSizing(p.sizing_mode);
    if (normalized.risk_unit === 'USDT') {
      setRiskUnit('usdt');
      setRiskUsdt(String(normalized.risk_value));
    } else {
      setRiskUnit('pct');
      setRisk(String(normalized.risk_value));
    }
    setDistance(String(p.dist_pct));
    setLeverage(String(p.leverage));
    setCount(p.num_recompras);
    setWorking(p.working_type);
    setProtect(true);
    setTrailing(p.trailing);
    setUnload(p.unload);
    setCycle((n) => n + 1);
    setFeedback(`Perfil «${p.name}» aplicado (${normalized.risk_unit === 'USDT' ? `${formatCurrency(normalized.risk_value, { digits: 2, unit: 'USDT', mode: localeMode })} fijo` : formatPercentage(normalized.risk_value, { digits: 2, mode: localeMode })}). Revisa la boleta.`);
  }

  async function submit(plan: EntryPlanPreview, now: number) {
    const tolAllowed = type === 'MARKET' && plan.market_tolerance_bps && plan.market_tolerance_bps > 0;
    if (
      sending.current || blocked || issue || unavailable || !active ||
      planIssue(plan, snapshot) || (type === 'MARKET' && !tolAllowed && livePrice !== plan.entry_price)
    ) return;
    if (
      now >= plan.expires_at || !snapshot.as_of || Math.abs(now - snapshot.as_of) >= 12000 ||
      !priceTime || now - priceTime >= 10000 || priceTime > now + 1500
    ) {
      setCycle((n) => n + 1);
      setFeedback('La propuesta o los datos caducaron. Vuelve a revisar.');
      return;
    }
    if (!crypto.randomUUID) {
      setFeedback('Se requiere una conexión segura para identificar la solicitud.');
      setCycle((n) => n + 1);
      return;
    }
    sending.current = true;
    setBusy(true);
    const id = crypto.randomUUID();
    try {
      const res = await engineApi.executeEntry({ ...inputs, request_id: id, plan_id: plan.plan_id }, safety.context);
      const order = res.order as { status?: string; executedQty?: string; orderId?: number; symbol?: string; clientOrderId?: string } | undefined;
      const simulated = res.simulation as { opened?: boolean; pending?: boolean } | undefined;
      if (
        res.dry_run === true && snapshot.dry_run && res.symbol === symbol && res.direction === side &&
        res.entry_qty === plan.entry_qty && (simulated?.opened === true || simulated?.pending === true)
      ) {
        setSubmitState('confirmed');
        setFeedback(
          simulated?.pending
            ? `Orden LIMIT simulada registrada para ${symbol}. Esperando cruce de precio.`
            : `Plan simulado para ${symbol}. Posición ${side} abierta en la cartera virtual.`
        );
      } else if (
        res.dry_run === false && !snapshot.dry_run && order?.status && order.orderId &&
        order.symbol === symbol && order.clientOrderId === id.replaceAll('-', '')
      ) {
        setSubmitState('confirmed');
        setFeedback(`${symbol} ${side}: ${order.status}. Ejecutado: ${order.executedQty ?? '—'} de ${plan.entry_qty}. Verifica posición y protección.`);
      } else {
        throw Error('Respuesta sin verificar.');
      }
    } catch (e) {
      setSubmitState('uncertain');
      setFeedback(`${e instanceof Error ? e.message : 'Sin respuesta.'} ${snapshot.dry_run ? '' :
        `Verifica ${id.replaceAll('-', '')} en Binance antes de repetir.`}`);
    } finally {
      await refreshSnapshot();
      setCycle((n) => n + 1);
      sending.current = false;
      setBusy(false);
    }
  }

  const ready = !unavailable && !issue && active;
  const key = JSON.stringify([inputs, cycle, blocked, safety.context, safety.limits, safety.automation]);
  const available = snapshot.fresh && snapshot.account ? snapshot.account.availableBalance : null;

  const hasOpenLeg = Boolean(position && (position.long || position.short));
  const singleLeg = hasOpenLeg && !(position?.long && position?.short) ? (position?.long ?? position?.short) : null;

  if (active && chartDraft && draftRejected) {
    return <div role="alert" className="ticket-scroll-body text-xs space-y-3">
      <p className="text-accent">No se importó el dibujo. Comprueba el estado de la operación anterior y la cuenta antes de volver a intentarlo.</p>
      {feedback && <p>{feedback}</p>}
      <button className="btn-quiet" type="button" onClick={clearChartDraft}>Volver a la boleta</button>
    </div>;
  }
  if (active && chartDraft && !busy && chartDraft.drawing.mode==='stop') {
    const d=chartDraft.drawing;
    const stats=positionStats(d,chartDraft.riskUsdt*100/d.riskPct);
    return <div className="ticket-scroll-body text-xs space-y-3">
      <h3 className="text-sm">Simulación {d.kind==='long'?'Long':'Short'} / {symbol}</h3>
      <p className="text-accent">Solo análisis. El motor de entrada no admite un stop loss convencional. No se enviará ninguna orden.</p>
      <dl className="ticket-totals">
        <div><dt>Entrada</dt><dd>{amount(d.entry,12)}</dd></div>
        <div><dt>Stop loss</dt><dd className="text-bad">{amount(d.stop,12)}</dd></div>
        <div><dt>Objetivo</dt><dd className="text-ok">{amount(d.target,12)}</dd></div>
        <div><dt>Cantidad estimada</dt><dd>{amount(stats?.qty,10)}</dd></div>
        <div><dt>Apalancamiento</dt><dd>{d.leverage}×</dd></div>
        <div><dt>Margen inicial</dt><dd>{amount(stats?.margin,2)} USDT</dd></div>
        <div><dt>Riesgo inicial</dt><dd>{amount(chartDraft.riskUsdt,4)} USDT</dd></div>
        <div><dt>PnL bruto al SL</dt><dd>{amount(stats?.stopPnl,4)} USDT</dd></div>
        <div><dt>Ganancia potencial</dt><dd>{amount(stats?.reward,4)} USDT</dd></div>
      </dl>
      <p className="text-muted">Valores teóricos sin comisiones. Para preparar una entrada con cobertura, edita el dibujo y elige «Cobertura reGrow».</p>
      <button type="button" className="btn-quiet w-full" onClick={clearChartDraft}>Volver a la boleta anterior</button>
    </div>;
  }

  return (
    <fieldset
      hidden={!active}
      className={active ? 'ticket-entry-shell min-w-0 text-xs' : 'hidden'}
      disabled={busy}
      onChange={() => {
        setFeedback('');
        setSubmitState('idle');
      }}
    >
      <div ref={fields} className="ticket-entry-fields terminal-scroll space-y-2.5">
        {chartDraft?.drawing.mode==='coverage' && <div className="text-xs space-y-1 border-b border-rule pb-2">
          <p className="text-cool">Borrador del gráfico / Cobertura</p>
          <p>Valores copiados una vez. El objetivo gráfico ({amount(chartDraft.drawing.target,12)}) es visual. Comprueba el TP y las cantidades en la revisión.</p>
          <button type="button" className="cursor-pointer text-muted underline" onClick={clearChartDraft}>Cerrar aviso y conservar campos</button>
        </div>}
        {/* Cabecera estilo Binance / Finandy: par + saldo disponible + perfiles */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="text-sm font-medium text-ink shrink-0">
              <span className="measured">{symbol}</span>
            </h2>
            <span className="text-[11px] text-muted truncate" title="Saldo disponible para nuevas órdenes">
              Disp. <b className="measured font-normal text-ink">{amount(available, 2)} USDT</b>
            </span>
          </div>
          <TicketProfiles
            current={validRisk && validDist && validLev && protect ? prefs : null}
            appliedProfileId={appliedProfileId}
            apply={apply}
          />
        </div>

        {snapshot.dry_run && (
          <p className="rounded-chip border border-rule bg-paper-3 px-2 py-1 text-[11px] text-muted leading-snug">
            Cartera virtual · sin órdenes reales.
          </p>
        )}

        {/* Dirección: cambio invalida niveles incompatibles y propuestas */}
        <div className="ticket-options ticket-side" role="group" aria-label="Dirección">
          {(['LONG', 'SHORT'] as const).map((s) => (
            <button
              type="button"
              key={s}
              aria-pressed={side === s}
              onClick={() => {
                if (side !== s) {
                  setSide(s);
                  setTrigger('');
                  setCycle((n) => n + 1);
                }
              }}
            >
              {s === 'LONG' ? <ArrowUpRight size={15} /> : <ArrowDownRight size={15} />}
              {s === 'LONG' ? 'Long' : 'Short'}
            </button>
          ))}
        </div>

        <div className="ticket-methods">
          <div className="ticket-options" role="group" aria-label="Tipo de orden">
            <button type="button" aria-pressed={type === 'LIMIT'} onClick={() => setType('LIMIT')}>Límite</button>
            <button type="button" aria-pressed={type === 'MARKET'} onClick={() => setType('MARKET')}>Mercado</button>
          </div>
          <select aria-label="Calcular por" value={sizing} onChange={(event) => {
            const mode = event.target.value;
            setSizing(mode === 'by_notional' ? 'by_notional' : mode === 'by_size' ? 'by_size' : 'by_trigger');
            setMargin('');
          }}>
            <option value="by_trigger">Por gatillo</option>
            <option value="by_size">Por margen</option>
            <option value="by_notional">Por tamaño</option>
          </select>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {type === 'LIMIT' ? (
            <Numeric label="Precio límite" value={entry} set={(v) => { setSeeded(true); setEntry(v); }} unit="USDT" />
          ) : (
            <div className="text-muted">Precio de mercado<div className="measured mt-1 py-1.5 text-ink">{amount(livePrice, 12)}</div></div>
          )}
          {byTrigger ? (
            <Numeric label={protect ? 'Gatillo de cobertura' : 'Referencia de cálculo'} value={trigger} set={setTrigger} unit="USDT" />
          ) : (
            <Numeric label={sizing === 'by_notional' ? 'Tamaño inicial' : 'Margen inicial'} value={margin} set={setMargin} unit="USDT" />
          )}
          <div>
            {type === 'LIMIT' && (
              <button
                type="button"
                disabled={!livePrice}
                className="text-cool cursor-pointer disabled:text-muted text-[11px]"
                onClick={() => setEntry(String(livePrice))}
              >
                Usar último precio
              </button>
            )}
          </div>
          {byTrigger ? (
            <div className="flex gap-1">
              {[4, 6, 8, 10].map((n) => (
                <button
                  type="button"
                  key={n}
                  className="flex-1 rounded-chip border border-rule py-0.5 text-[10px] text-ink-2 cursor-pointer hover:border-muted"
                  disabled={!base || base <= 0}
                  onClick={() => base && setTrigger(String(Number((base * (1 + (side === 'LONG' ? -n : n) / 100)).toPrecision(12))))}
                >
                  {side === 'LONG' ? '−' : '+'}{n}%
                </button>
              ))}
            </div>
          ) : sizing === 'by_size' ? (
            <div className="flex gap-1" role="group" aria-label="Margen inicial como porcentaje del disponible">
              {[25, 50, 75, 100].map(percent => {
                const value = Math.floor((available ?? 0) * percent) / 100;
                return (
                  <button key={percent} type="button" disabled={!!unavailable || !Number.isFinite(value) || value <= 0}
                    title={`${percent}% del saldo disponible como margen inicial`}
                    onClick={() => setMargin(value.toFixed(2))}
                    className="flex-1 rounded-chip border border-rule py-0.5 text-[10px] text-ink-2 cursor-pointer hover:border-muted">
                    {percent}%
                  </button>
                );
              })}
            </div>
          ) : <div className="text-[10px] text-muted">Valor inicial de la posición, sin incluir recompras.</div>}
        </div>

        {/* Riesgo en % o USDT + Apalancamiento con presets rápidos */}
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-1">
              <span className="text-muted text-[11px]">Riesgo objetivo</span>
              <div className="inline-flex rounded-chip border border-rule bg-paper-3 p-0.5 text-[10px]" role="group" aria-label="Unidad de riesgo">
                <button
                  type="button"
                  aria-pressed={riskUnit === 'pct'}
                  onClick={() => setRiskUnit('pct')}
                  className={`px-1.5 rounded-chip cursor-pointer ${riskUnit === 'pct' ? 'bg-cool-soft text-cool' : 'text-muted'}`}
                >
                  %
                </button>
                <button
                  type="button"
                  aria-pressed={riskUnit === 'usdt'}
                  onClick={() => setRiskUnit('usdt')}
                  className={`px-1.5 rounded-chip cursor-pointer ${riskUnit === 'usdt' ? 'bg-cool-soft text-cool' : 'text-muted'}`}
                >
                  USDT
                </button>
              </div>
            </div>
            {riskUnit === 'pct' ? (
              <>
                <span className="relative block">
                  <input
                    aria-label="Riesgo objetivo"
                    autoComplete="off"
                    inputMode="decimal"
                    value={risk}
                    onChange={(e) => setRisk(e.target.value)}
                    className="console-input measured w-full pl-2 pr-6"
                  />
                  <span className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-[11px] text-muted">%</span>
                </span>
                <div className="flex gap-1">
                  {['0.5', '1', '2', '3'].map((p) => (
                    <button
                      type="button"
                      key={p}
                      onClick={() => setRisk(p)}
                      className="flex-1 rounded-chip border border-rule py-0.5 text-[10px] measured text-ink-2 cursor-pointer hover:border-cool"
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <span className="relative block">
                  <input
                    aria-label="Riesgo objetivo en USDT"
                    autoComplete="off"
                    inputMode="decimal"
                    value={riskUsdt}
                    onChange={(e) => setRiskUsdt(e.target.value)}
                    className="console-input measured w-full pl-2 pr-12"
                  />
                  <span className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-[11px] text-muted">USDT</span>
                </span>
                <div className="flex gap-1">
                  {['10', '25', '50', '100'].map((u) => (
                    <button
                      type="button"
                      key={u}
                      onClick={() => setRiskUsdt(u)}
                      className="flex-1 rounded-chip border border-rule py-0.5 text-[10px] measured text-ink-2 cursor-pointer hover:border-cool"
                    >
                      {u}
                    </button>
                  ))}
                </div>
              </>
            )}
            <p className="text-[10px] text-muted measured leading-snug" data-testid="risk-equivalence">
              {riskEquivalentText}
            </p>
          </div>

          <div className="space-y-1">
            <Numeric label="Apalancamiento" value={leverage} set={setLeverage} unit="×" />
            <div className="flex gap-1">
              {['5', '10', '15', '20'].map((lv) => (
                <button
                  type="button"
                  key={lv}
                  onClick={() => setLeverage(lv)}
                  className="flex-1 rounded-chip border border-rule py-0.5 text-[10px] measured text-ink-2 cursor-pointer hover:border-cool"
                >
                  {lv}×
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Protección rápida + Avanzado bajo demanda */}
        <div className="border-t border-rule pt-2 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Switch
              label="Auto-proteger"
              tone="cyan"
              checked={protect}
              onChange={(enabled) => {
                if (!enabled && !validDist) setDistance(String(cfg.dist_pct));
                setProtect(enabled);
              }}
            />
            {protect && (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-muted">Recompras</span>
                <div className="ticket-options w-24" aria-label="Número de recompras" role="group">
                  {[0, 1, 2].map((n) => (
                    <button
                      type="button"
                      key={n}
                      aria-pressed={count === n}
                      onClick={() => {
                        setCount(n);
                        if (!n) {
                          setUnload(false);
                          if (!validDist) setDistance(String(cfg.dist_pct));
                        }
                      }}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {!protect && (
            <p role="alert" className="text-accent">Entrada sin cobertura, recompras ni TP automático. La pérdida puede superar el objetivo.</p>
          )}

          {protect && (
            <details className="rounded-pill border border-rule bg-paper-3 px-2.5 py-1.5">
              <summary className="cursor-pointer text-ink-2 flex items-center justify-between gap-2 text-[11px]">
                <span>Avanzado ▾</span>
                <span className="measured text-cool">
                  {count ? `${distance}%` : '0 rec.'} · {snapshot.dry_run ? 'Last' : working === 'MARK_PRICE' ? 'Mark' : 'Last'}
                  {tolEnabled && type === 'MARKET' ? ` · ${tolBps} bps` : ''}
                </span>
              </summary>
              <div className="space-y-2.5 pt-2.5">
                <div className="grid grid-cols-2 gap-2 items-end">
                  <Numeric label="Distancia" value={distance} set={setDistance} unit="%" disabled={!count} />
                  {snapshot.dry_run ? (
                    <div className="text-muted text-[11px] pb-2">Referencia: Último precio</div>
                  ) : (
                    <label className="block text-muted">
                      Referencia gatillo
                      <select
                        aria-label="Referencia del gatillo"
                        value={working}
                        className="console-input mt-1 w-full px-2"
                        onChange={(e) => setWorking(e.target.value as EntryPreferences['working_type'])}
                      >
                        <option value="MARK_PRICE">Mark Price</option>
                        <option value="CONTRACT_PRICE">Last Price</option>
                      </select>
                    </label>
                  )}
                </div>

                {type === 'MARKET' && (
                  <div className="space-y-1.5 border-t border-rule pt-2">
                    <Switch label="Tolerancia previa de cotización (bps)" tone="cyan" checked={tolEnabled} onChange={setTolEnabled} />
                    {tolEnabled && (
                      <div className="space-y-1">
                        <Numeric label="Tolerancia máxima favorable" value={tolBps} set={setTolBps} unit="bps" />
                        <p className="text-muted">Solo evalúa la cotización antes de enviar (máx. 100 bps). Una orden MARKET nunca garantiza precio final ni limita deslizamiento; si el fill difiere del plan, pasa a cobertura conservadora y revisión manual.</p>
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-2 border-t border-rule pt-2">
                  <Switch label="Trailing asistido a 1,2R" tone="cyan" checked={trailing} onChange={setTrailing} />
                  {trailing && (
                    <p className="text-muted">Sin recompras ejecutadas, propone/ajusta cobertura a +1R y sigue al mejor precio a 0,2R.</p>
                  )}
                  <div>
                    <Switch label="Descargar recompras en equilibrio" tone="cyan" checked={unload} onChange={setUnload} disabled={!count} />
                  </div>
                  {unload && (
                    <p className="text-muted">Descarga el exceso sobre la base en break even estimado y rearma las recompras si el riesgo lo permite.</p>
                  )}
                </div>
              </div>
            </details>
          )}
        </div>
      </div>

      {/* Pie fijo: estado explícito, gestión cuando existe posición, resumen y CTA principal siempre visible */}
      <div className="ticket-sticky-footer space-y-1.5">
        {hasOpenLeg && position && (
          <div className="rounded-chip border border-cool bg-cool-soft/35 px-2 py-1.5 space-y-1 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink">Posición abierta en {symbol}</span>
              <span className="text-muted">Nueva entrada bloqueada</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {singleLeg && onManual && <button type="button" className="btn-quiet min-h-6 px-2 text-[10px]" onClick={onManual}>TP / SL</button>}
              {!snapshot.dry_run && !position.manual_exits?.length && !position.protection && singleLeg && onSwitchTab && (
                <button type="button" className="btn-quiet min-h-6 px-2 text-[10px]" onClick={() => onSwitchTab('protect')}>
                  Proteger
                </button>
              )}
              {position.long && position.short && onSwitchTab && (
                <button type="button" className="btn-quiet min-h-6 px-2 text-[10px]" onClick={() => onSwitchTab('hedge')}>
                  Desmonte
                </button>
              )}
              {!snapshot.dry_run && !position.manual_exits?.length && singleLeg && onSwitchTab && (
                <button type="button" className="btn-quiet min-h-6 px-2 text-[10px]" onClick={() => onSwitchTab('tp')}>
                  Auto-TP
                </button>
              )}
              {onCloseTarget && singleLeg && (
                <button
                  type="button"
                  className="btn-quiet min-h-6 px-2 text-[10px]"
                  onClick={() => onCloseTarget({ scope: 'LEG', symbol, leg: singleLeg.side, percent: 50 })}
                >
                  Revisar cierre 50%
                </button>
              )}
              {onCloseTarget && position.long && position.short && (
                <button
                  type="button"
                  className="btn-danger min-h-6 px-2 text-[10px]"
                  onClick={() => onCloseTarget({ scope: 'SYMBOL', symbol })}
                >
                  Revisar cierre ambas
                </button>
              )}
            </div>
          </div>
        )}
        {feedback && (
          <p role="status" className={`break-words text-[11px] ${submitState === 'confirmed' ? 'text-ok' : submitState === 'uncertain' ? 'text-bad' : 'text-accent'}`}>
            {submitState === 'confirmed' ? 'Confirmado · ' : submitState === 'uncertain' ? 'Resultado incierto · ' : ''}
            {feedback}
          </p>
        )}
        {busy ? (
          <p role="status" className="text-cool text-[11px]">Enviando · esperando confirmación del motor…</p>
        ) : ready ? (
          <Estimate
            key={key}
            {...{ inputs, snapshot, blocked, livePrice, publish, clock, submit }}
            onUseMaximum={(value) => setMargin(value.toLocaleString(localeMode === 'es' ? 'es-ES' : 'en-US', { useGrouping: false, maximumFractionDigits: 8 }))}
            recalculate={() => {
              setCycle((n) => n + 1);
              setFeedback('');
              setSubmitState('idle');
            }}
          />
        ) : hasOpenLeg && !unavailable ? null : (
          <div className="space-y-1.5">
            <p className="text-muted text-xs">{unavailable || issue}</p>
            {blocked && !hasOpenLeg && <p className="text-[11px] text-accent leading-snug">{blocked}</p>}
            <button type="button" className="btn-primary w-full" disabled>Revisar {side}</button>
          </div>
        )}
      </div>
    </fieldset>
  );
}

function Estimate({ inputs, snapshot, blocked, livePrice, publish, clock, submit, recalculate, onUseMaximum }: {
  inputs: EntryInputs; snapshot: EngineSnapshot; blocked: string; livePrice: number | null; publish: Props['publish'];
  clock: number; submit: Submit; recalculate: () => void; onUseMaximum: (value: number) => void;
}) {
  const [draft] = useState(inputs);
  const [plan, setPlan] = useState<EntryEstimate | null>(null);
  const [review, setReview] = useState<EntryPlanPreview | null>(null);
  const [error, setError] = useState('');
  const [maximum, setMaximum] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const lock = useRef(false);
  const ctx = snapshot.safety.context;

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await engineApi.estimateEntry(draft, ctx, controller.signal);
        if (controller.signal.aborted) return;
        setMaximum(result.max_initial_notional_by_risk ?? null);
        validatePlan(result, draft);
        setPlan(result);
        publish(result);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'No se pudo estimar la entrada.');
      }
    }, 550);
    return () => {
      controller.abort();
      clearTimeout(timer);
      publish(null);
    };
  }, [draft, ctx, publish]);

  async function prepare() {
    if (lock.current || blocked || !plan || planIssue(plan, snapshot)) return;
    lock.current = true;
    setLoading(true);
    setError('');
    try {
      const result = await engineApi.previewEntry(draft, ctx);
      validatePlan(result, draft);
      if (!result.plan_id || !Number.isFinite(result.expires_at) || result.expires_at <= Date.now()) {
        throw Error('La propuesta ya caducó.');
      }
      setReview(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo revisar la entrada.');
    } finally {
      lock.current = false;
      setLoading(false);
    }
  }

  const warning = blocked || (plan && planIssue(plan, snapshot));
  const marketOutdated = Boolean(plan?.order_type === 'MARKET' && livePrice !== plan.entry_price);
  const statusChip = loading
    ? { label: 'Verificando', cls: 'chip-cool' }
    : !plan && !error
      ? { label: 'Calculando', cls: 'chip-cool' }
      : error
        ? { label: 'Revisión necesaria', cls: 'chip-bad' }
        : marketOutdated
          ? { label: 'Plan desactualizado', cls: 'chip-accent' }
          : { label: 'Plan disponible', cls: 'chip-ok' };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <span className={`chip shrink-0 ${statusChip.cls}`}>{statusChip.label}</span>
          <span className="text-muted truncate measured">
            {plan ? `${amount(plan.entry_qty, 12)} ${plan.symbol.slice(0, -4)} @ ${amount(plan.entry_price, 12)}` :
              error ? 'Pendiente' : '…'}
          </span>
        </span>
        <button type="button" aria-label="Recalcular plan" className="cursor-pointer p-0.5 text-cool shrink-0" onClick={recalculate}>
          <RefreshCw size={12} />
        </button>
      </div>
      {plan && <Totals plan={plan} />}
      {draft.sizing_mode !== 'by_trigger' && maximum !== null && (
        <div className="text-[11px] text-muted">
          <p>Máximo inicial por riesgo: {amount(maximum, 8)} USDT · margen: {amount(maximum / draft.leverage, 8)} USDT.</p>
          <p>No incluye límites de saldo ni filtros del exchange; se verifican al revisar.</p>
          {maximum > 0 && <button type="button" className="text-cool cursor-pointer" onClick={() => {
            const value = draft.sizing_mode === 'by_notional' ? maximum : maximum / draft.leverage;
            onUseMaximum(Math.floor(value * 1e8) / 1e8);
          }}>Usar máximo por riesgo</button>}
        </div>
      )}
      {plan?.summary?.over_target && <p className="text-[11px] text-bad">El redondeo del contrato supera el riesgo objetivo.</p>}
      {plan?.order_type === 'MARKET' && livePrice !== plan.entry_price && (
        <p className="text-[11px] text-accent">El último precio cambió. Al revisar se recalculará el plan.</p>
      )}
      {error && <p role="alert" className="text-[11px] text-bad">{error}</p>}
      {warning && <p className="text-[11px] text-accent">{warning}</p>}
      <button type="button" className="btn-primary w-full" disabled={!plan || !!warning || loading} onClick={prepare}>
        {loading ? 'Verificando…' : `Revisar ${inputs.direction} / ${snapshot.dry_run ? 'Simulación' : 'Real'}`}
      </button>
      {review && (
        <Review
          {...{ snapshot, clock, livePrice, submit }}
          plan={review}
          close={() => setReview(null)}
          changed={
            JSON.stringify(plan?.levels) !== JSON.stringify(review.levels) ||
            plan?.trigger_price !== review.trigger_price ||
            plan?.balance !== review.balance
          }
        />
      )}
    </div>
  );
}

function Review({ plan, snapshot, livePrice, changed, clock, submit, close }: {
  plan: EntryPlanPreview; snapshot: EngineSnapshot; livePrice: number | null; changed: boolean; clock: number;
  submit: Submit; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [ack, setAck] = useState(false);
  const [invalidated, setInvalidated] = useState('');
  const [nowTick, setNowTick] = useState(() => Math.max(clock, Date.now()));
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const effectiveNow = Math.max(clock, nowTick);
  const left = Math.min(30, Math.max(0, Math.ceil((plan.expires_at - effectiveNow) / 1000)));
  const hasTolerance = Boolean(plan.order_type === 'MARKET' && plan.market_tolerance_bps && plan.market_tolerance_bps > 0);
  const tolQuoteExceeded = Boolean(
    hasTolerance && livePrice != null && (
      (plan.direction === 'LONG' && livePrice > plan.entry_price)
      || (plan.direction === 'SHORT' && livePrice < plan.entry_price)
      || (Math.abs(livePrice - plan.entry_price) * 10000 > plan.entry_price * (plan.market_tolerance_bps ?? 0))
    )
  );
  const needsAck = changed || !plan.auto_protect || plan.summary?.over_target || hasTolerance;
  const issue = invalidated || (!left ? 'La propuesta caducó. Vuelve a revisar.' :
    plan.order_type === 'MARKET' && !hasTolerance && livePrice !== plan.entry_price ? 'Cambió el precio de mercado. Vuelve a revisar.' :
    tolQuoteExceeded ? 'La cotización salió de la tolerancia previa favorable. Vuelve a revisar.' :
    planIssue(plan, snapshot));
  if (issue && !invalidated) setInvalidated(issue);

  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  return (
    <dialog ref={ref} aria-labelledby="review-title" className="ticket-dialog" onCancel={close}>
      <header>
        <div>
          <h2 id="review-title">{plan.symbol} / {plan.direction} / {plan.order_type} / {plan.leverage}×</h2>
          <p className={`mt-1 ${snapshot.dry_run ? 'text-accent' : 'text-bad'}`}>
            {snapshot.dry_run ? 'Simulación sin órdenes' : `Real / ${snapshot.safety.account}`} / {left} s
          </p>
        </div>
        <button type="button" className="btn-quiet" aria-label="Cerrar revisión" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="space-y-3 px-4 pb-4 pt-1">
        {changed && <p className="mt-2 text-accent">Cambió el saldo o el plan desde la estimación inicial. Comprueba los importes.</p>}
        {snapshot.dry_run && (
          <p className="text-accent">
            {plan.order_type === 'LIMIT'
              ? 'Orden LIMIT virtual: quedará pendiente hasta que una cotización pública cruce el nivel límite.'
              : 'Entrada MARKET virtual al precio del plan.'}
            {plan.auto_protect && ' En simulación Hedge Mode la cobertura al gatillo abre la pata contraria virtual.'}
          </p>
        )}
        <PlanRows plan={plan} simulated={snapshot.dry_run} />
        <Totals plan={plan} />
        <div className="rounded-pill border border-rule bg-paper-3 px-3 py-2 text-[11px] space-y-1 text-ink-2">
          <div className="flex justify-between gap-2">
            <span className="text-muted">Objetivo configurado</span>
            <span className="measured text-ink">
              {plan.risk_unit === 'USDT' || plan.risk_usdt != null
                ? `${formatCurrency(plan.risk_usdt ?? plan.summary?.target, { digits: 2, unit: 'USDT' })} fijo (${formatPercentage(plan.risk_pct, { digits: 2 })})`
                : `${formatPercentage(plan.risk_pct, { digits: 2 })} (${formatCurrency(plan.summary?.target, { digits: 2, unit: 'USDT' })})`}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted">Riesgo calculado al gatillo</span>
            <span className={`measured ${plan.summary?.over_target ? 'text-bad' : 'text-accent'}`}>
              {plan.summary?.risk == null ? 'Sin cobertura' : formatCurrency(plan.summary.risk, { digits: 4, unit: 'USDT' })}
            </span>
          </div>
          {plan.summary?.risk != null && plan.summary?.target != null && (
            <div className="flex justify-between gap-2">
              <span className="text-muted">Diferencia por redondeo</span>
              <span className={`measured ${Number(plan.summary.risk) > Number(plan.summary.target) ? 'text-bad' : 'text-muted'}`}>
                {formatPnL(Number(plan.summary.risk) - Number(plan.summary.target), { digits: 4, unit: 'USDT' })}
              </span>
            </div>
          )}
          <p className="text-muted pt-1 border-t border-rule">
            Costes no incluidos: comisiones de entrada/salida, financiación (funding) y deslizamiento de mercado.
          </p>
        </div>
        {plan.auto_protect ? (
          <div className="space-y-1 text-muted">
            <p className="flex gap-1.5 items-center text-cool">
              <ShieldCheck size={15} /> Cobertura prevista por {plan.working_type === 'MARK_PRICE' ? 'Mark Price' : 'Last Price'}
            </p>
            {plan.trailing && <p>Trailing asistido: alerta a {amount(plan.entry_price + 1.2 * (plan.entry_price - plan.trigger_price))}. Ajuste manual.</p>}
            {plan.unload && <p>Descarga automática en equilibrio. Base a conservar: {plan.entry_qty}.</p>}
            <p>
              {!snapshot.dry_run && 'La cobertura puede superar la posición antes de completar las recompras. '}
              El riesgo al gatillo excluye comisiones, financiación y deslizamiento. La pérdida puede ser mayor.
            </p>
          </div>
        ) : (
          <p className="text-bad">Sin cobertura, recompras ni TP automático. La pérdida no está limitada al objetivo.</p>
        )}
        {!snapshot.dry_run && <p>Al confirmar, el motor solicitará {plan.leverage}× para {plan.symbol} y enviará la orden si supera los controles de riesgo.</p>}
        {plan.summary?.over_target && <p className="text-bad">El riesgo al gatillo supera el objetivo por el redondeo del contrato.</p>}
        {hasTolerance && (
          <p className="text-accent">
            Tolerancia previa autorizada: hasta {plan.market_tolerance_bps} bps en movimiento favorable antes del envío.
            No garantiza el precio final ni limita el deslizamiento real de ejecución; si el fill difiere del aprobado,
            el motor colocará cobertura conservadora de un solo nivel sin recompras y marcará la entrada en revisión manual.
          </p>
        )}
        {needsAck && (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            He revisado {plan.auto_protect ? 'los niveles, la tolerancia previa y el riesgo al gatillo' : 'la entrada sin cobertura'}.
          </label>
        )}
        {issue && <p role="alert" className="text-accent">{issue}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-quiet" onClick={close}>Volver</button>
          <button
            type="button"
            className={snapshot.dry_run ? 'btn-primary' : 'btn-danger'}
            disabled={!!issue || (needsAck && !ack)}
            onClick={() => submit(plan, Date.now())}
          >
            {snapshot.dry_run ? 'Confirmar simulación' : `Enviar ${plan.direction} a Binance`}
          </button>
        </div>
      </div>
    </dialog>
  );
}
