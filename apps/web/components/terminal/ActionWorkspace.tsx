'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import {
  Shield,
  Layers,
  Target,
  Loader2,
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';
import {
  engineApi,
  EntryEstimate,
  ExitOptions,
  ProtectionPlanPreview,
  HedgePlanPreview,
  PositionGroup,
  SafetyTarget,
} from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { ChartPriceLineSpec } from './PriceLadderChart';
import { WorkspaceTab } from './LivePositionsPanel';
import { Switch } from '@/components/ui/Switch';
import { EntryTicket } from './EntryTicket';
import type { ChartDraft } from './chartPosition';
import { shortcutBlocked } from './shortcuts';

interface ActionWorkspaceProps {
  symbol: string;
  livePrice: number | null;
  priceTime: number | null;
  pickedChartPrice: number | null;
  chartDraft: ChartDraft | null;
  clearChartDraft: () => void;
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  position: PositionGroup | null;
  onCloseTarget?: (target: SafetyTarget) => void;
  onManual?: () => void;
  onPreviewLinesChange: (lines: ChartPriceLineSpec[]) => void;
  onEstimate: (plan: EntryEstimate | null) => void;
  clock: number;
}

const exitsOff = { trailing: false, unload: false };

function ExitControls({ value, onChange, count }: {
  value: ExitOptions;
  onChange: (value: ExitOptions) => void;
  count: number;
}) {
  return (
    <fieldset className="space-y-2.5 border-t border-rule pt-3 text-xs">
      <legend className="pr-2 text-muted">Gestión de salida</legend>
      <Switch checked={value.trailing} label="Trailing asistido · 1,2R"
        onChange={(trailing) => onChange({ ...value, trailing })} tone="cyan" />
      {value.trailing && (
        <p className="leading-relaxed text-muted">
          Sin recompras ejecutadas: propone +1R y sigue al mejor precio a 0,2R.
          Ajustas la cobertura en Binance. Tras verificarla, el motor retira el TP de la terminal y las recompras.
        </p>
      )}
      <div>
        <Switch checked={count > 0 && value.unload} disabled={count === 0}
          label="Descargar recompras en break even"
          onChange={(unload) => onChange({ ...value, unload })} tone="cyan" />
      </div>
      {count > 0 && value.unload && (
        <p className="leading-relaxed text-muted">
          Orden límite automática por el exceso sobre la base, con costes estimados.
          El grid se rearma al confirmar la descarga. Durante el rearme la cobertura puede superar la posición.
        </p>
      )}
      {(value.trailing || (count > 0 && value.unload)) && (
        <p className="text-accent">Si hay que reemplazar la cobertura, el motor pausa la acción y avisa.</p>
      )}
    </fieldset>
  );
}

function ExitPreview({ plan }: { plan: ProtectionPlanPreview }) {
  if (!plan.valid || (!plan.trailing && !plan.unload)) return null;
  const entry = plan.levels[0].price;
  const risk = entry - plan.trigger_price;
  return (
    <div className="space-y-1 text-xs text-ink-2">
      {plan.trailing && (
        <p>Alerta de trailing: <strong className="measured">{Number((entry + 1.2 * risk).toPrecision(8))}</strong>
          {' · '}Primera cobertura propuesta: {Number((entry + risk).toPrecision(8))}</p>
      )}
      {plan.unload && <p>Descarga en BE estimado · Base a conservar: {plan.levels[0].qty}</p>}
    </div>
  );
}

function checkExitSupport(sent: ExitOptions, received: ExitOptions) {
  if ((sent.trailing && !received.trailing) || (sent.unload && !received.unload)) {
    throw new Error('El motor conectado no confirmó las opciones de salida. Actualiza el motor y vuelve a calcular.');
  }
}

export function ActionWorkspace({
  symbol,
  livePrice,
  priceTime,
  pickedChartPrice,
  chartDraft,
  clearChartDraft,
  activeTab,
  onTabChange,
  position,
  onCloseTarget,
  onManual,
  onPreviewLinesChange,
  onEstimate,
  clock,
}: ActionWorkspaceProps) {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const cfg = snapshot?.config;
  const ctx = snapshot?.safety.context;
  const simulated = !!snapshot?.dry_run;
  const currentTab: WorkspaceTab = simulated && activeTab !== 'entry' && activeTab !== 'hedge' ? 'entry' : activeTab;
  const version = useRef(0);
  const blocked = !engineOnline || !snapshot?.fresh;
  const hydratedCfgRef = useRef(false);
  const priceSeededSymbolRef = useRef<string | null>(null);
  const [protExits, setProtExits] = useState(exitsOff);
  const [workingType, setWorkingType] = useState<'MARK_PRICE' | 'CONTRACT_PRICE'>(
    cfg?.working_type ?? 'MARK_PRICE'
  );
  // ── Proteger Posición ──
  const [protRiskPct, setProtRiskPct] = useState<string>(String(cfg?.risk_pct ?? 5));
  const [protDistPct, setProtDistPct] = useState<string>(String(cfg?.dist_pct ?? 3));
  const [protRecompras, setProtRecompras] = useState<number>(cfg?.num_recompras ?? 2);
  const [protPreview, setProtPreview] = useState<ProtectionPlanPreview | null>(null);
  const [protError, setProtError] = useState<string | null>(null);

  // ── Desmonte de Cobertura ──
  const [hedgeLado, setHedgeLado] = useState<'short' | 'long'>('short');
  const [hedgePct, setHedgePct] = useState<5 | 10 | 25 | 50 | 100>(10);
  const [hedgeStartPrice, setHedgeStartPrice] = useState<string>('');
  const [hedgeMaxLoss, setHedgeMaxLoss] = useState<string>('15');
  const [hedgePreview, setHedgePreview] = useState<HedgePlanPreview | null>(null);
  const [hedgeError, setHedgeError] = useState<string | null>(null);

  // ── Auto-TP ──
  const [tpPct, setTpPct] = useState<string>('2');
  const [tpError, setTpError] = useState<string | null>(null);

  // ── Envío y modales ──
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  useEffect(() => {
    if (!cfg || hydratedCfgRef.current) return;
    hydratedCfgRef.current = true;
    setProtRiskPct(String(cfg.risk_pct));
    setProtDistPct(String(cfg.dist_pct));
    setProtRecompras(cfg.num_recompras);
    setWorkingType(cfg.working_type);
  }, [cfg]);

  useEffect(() => {
    if (!livePrice || livePrice <= 0) return;
    if (priceSeededSymbolRef.current === symbol) return;
    priceSeededSymbolRef.current = symbol;
    setHedgeStartPrice(String(livePrice));
  }, [symbol, livePrice]);

  const [lastPick, setLastPick] = useState(pickedChartPrice);
  if (lastPick !== pickedChartPrice) {
    setLastPick(pickedChartPrice);
    if (activeTab === 'hedge' && pickedChartPrice) setHedgeStartPrice(String(pickedChartPrice));
  }

  const emitLines = useCallback(
    (lines: ChartPriceLineSpec[]) => {
      onPreviewLinesChange(lines);
    },
    [onPreviewLinesChange]
  );

  const draft = JSON.stringify([activeTab, workingType, hedgeLado, hedgePct, hedgeStartPrice,
    hedgeMaxLoss, protRiskPct, protDistPct, protRecompras, protExits, blocked]);
  const [previousDraft, setPreviousDraft] = useState(draft);
  if (previousDraft !== draft) {
    setPreviousDraft(draft);
    setHedgePreview(null);
    setProtPreview(null);
  }
  useEffect(() => {
    version.current++;
    if (currentTab !== 'entry') emitLines([]);
  }, [currentTab, draft, emitLines]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shortcutBlocked(event)) return;
      const key = event.key.toLowerCase();
      const next: WorkspaceTab | null = key === 'e' ? 'entry'
        : key === 'p' ? 'protect' : key === 'd' ? 'hedge' : key === 't' ? 'tp' : null;
      if (!next) return;
      event.preventDefault();
      if (simulated && next !== 'entry' && next !== 'hedge') return;
      if (submitting || next === currentTab) return;
      onTabChange(next);
      setFeedback(null);
      emitLines([]);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentTab, submitting, onTabChange, emitLines, simulated]);

  const protectionPayload = {
    symbol,
    risk_pct: parseFloat(protRiskPct) || 0,
    dist_pct: parseFloat(protDistPct) || 0,
    num_recompras: protRecompras,
    working_type: workingType,
    trailing: protExits.trailing,
    unload: protRecompras > 0 && protExits.unload,
  };
  const protectionCurrent = protPreview && Object.entries(protectionPayload).every(
    ([key, value]) => (protPreview[key as keyof typeof protectionPayload] ?? false) === value
  );

  const handlePreviewProtection = async () => {
    const seq = ++version.current;
    setProtError(null);
    setFeedback(null);
    try {
      const res = await engineApi.previewProtection(protectionPayload, ctx);
      if (seq !== version.current) return;
      checkExitSupport(protectionPayload, res);
      setProtPreview(res);

      const lines: ChartPriceLineSpec[] = res.levels.map((lvl) => ({
        price: lvl.price,
        title: `Plan · ${lvl.tag}`,
        role: 'cool',
        basis: 'planned',
        dashed: true,
      }));
      if (res.trigger_price > 0) {
        lines.push({
          price: res.trigger_price,
          title: 'Plan · Gatillo de cobertura',
          role: 'accent',
          basis: 'planned',
          dashed: true,
          lineWidth: 2,
        });
      }
      if (res.clean_tp) {
        lines.push({
          price: res.clean_tp.price,
          title: 'Plan · Auto-TP 1:1.5',
          role: 'ok',
          basis: 'planned',
          dashed: true,
        });
      }
      emitLines(lines);
    } catch (err) {
      if (seq !== version.current) return;
      setProtPreview(null);
      setProtError(err instanceof Error ? err.message : 'Error calculando protección');
      emitLines([]);
    }
  };

  const handlePlaceProtection = async () => {
    if (!protectionCurrent || !protPreview?.valid) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await engineApi.placeProtection({ ...protectionPayload, plan_id: protPreview.plan_id }, ctx);
      setFeedback({
        type: 'ok',
        text: res.dry_run
          ? `Protección simulada en ${symbol}.`
          : `Protección registrada en ${symbol}. Comprueba la confirmación.`,
      });
      await refreshSnapshot();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error activando protección',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePreviewHedge = async () => {
    const seq = ++version.current;
    setHedgeError(null);
    setFeedback(null);
    try {
      const res = await engineApi.previewHedge({
        symbol,
        lado: hedgeLado,
        pct: hedgePct,
        precio_inicio: parseFloat(hedgeStartPrice) || livePrice || 0,
        perdida_max_usd: parseFloat(hedgeMaxLoss) || 0,
      }, ctx);
      if (seq !== version.current) return;
      setHedgePreview(res);

      const lines: ChartPriceLineSpec[] = res.orders.map((o) => ({
        price: o.precio,
        title: `Plan · Grilla #${o.level} (${o.cantidad})`,
        role: 'cool',
        basis: 'planned',
        dashed: true,
      }));
      if (res.sl_price) {
        lines.push({
          price: res.sl_price,
          title: 'Plan · SL conservador',
          role: 'bad',
          basis: 'planned',
          dashed: true,
          lineWidth: 2,
        });
      }
      emitLines(lines);
    } catch (err) {
      if (seq !== version.current) return;
      setHedgePreview(null);
      setHedgeError(err instanceof Error ? err.message : 'Error calculando desmonte');
      emitLines([]);
    }
  };

  const handleStartHedge = async () => {
    if (!hedgePreview || !hedgePreview.valid) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await engineApi.startHedge({
        plan_id: hedgePreview.plan_id,
        symbol,
        lado: hedgeLado,
        pct: hedgePct,
        precio_inicio: parseFloat(hedgeStartPrice) || livePrice || 0,
        perdida_max_usd: parseFloat(hedgeMaxLoss) || 0,
      }, ctx);
      setFeedback({
        type: 'ok',
        text: res.dry_run
          ? `Grilla de desmonte simulada para ${symbol}.`
          : `Grilla de desmonte iniciada en ${symbol}.`,
      });
      await refreshSnapshot();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error iniciando desmonte',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartTp = async () => {
    setTpError(null);
    setFeedback(null);
    const pctNum = parseFloat(tpPct);
    if (!Number.isFinite(pctNum) || pctNum <= 0) {
      setTpError('Ingresa un porcentaje mayor a 0.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await engineApi.startTp(symbol, pctNum, ctx);
      setFeedback({
        type: 'ok',
        text: res.dry_run
          ? `Auto-TP ${pctNum}% simulado en ${symbol}.`
          : `Monitoreo Auto-TP ${pctNum}% iniciado en ${symbol}. La orden está pendiente de confirmación en Binance.`,
      });
      await refreshSnapshot();
    } catch (err) {
      setTpError(err instanceof Error ? err.message : 'Error activando Auto-TP');
    } finally {
      setSubmitting(false);
    }
  };

  const singleLeg =
    position && !(position.long && position.short) ? position.long || position.short : null;
  const estTpPrice =
    singleLeg && parseFloat(tpPct) > 0
      ? singleLeg.entryPrice *
        (1 + (singleLeg.side === 'LONG' ? 1 : -1) * (parseFloat(tpPct) / 100))
      : null;

  const tabs: { id: WorkspaceTab; label: string; icon: typeof Shield }[] = [
    { id: 'protect', label: 'Proteger', icon: Shield },
    { id: 'hedge', label: 'Desmonte', icon: Layers },
    { id: 'tp', label: 'Auto-TP', icon: Target },
  ];
  const strategy = simulated || (position?.long && position.short) ? 'hedge' : position?.protection ? 'tp' : 'protect';
  const selectTool = (tab: WorkspaceTab) => {
    if (currentTab === tab) return;
    onTabChange(tab);
    setFeedback(null);
    emitLines([]);
  };

  return (
    <>
      <div className="ticket-workspace-root">
        <div className="ticket-tabs" role="tablist" aria-label="Herramientas de ejecución">
          <button type="button" role="tab" disabled={submitting} aria-selected={currentTab === 'entry'}
            onClick={() => selectTool('entry')}>Orden</button>
          <button type="button" role="tab" disabled={submitting} aria-selected={currentTab !== 'entry'}
            onClick={() => selectTool(currentTab === 'entry' ? strategy : currentTab)}>Estrategias</button>
        </div>
        {currentTab !== 'entry' && <div className="grid grid-cols-3 border-b border-rule shrink-0" role="group" aria-label="Estrategia">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = currentTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                title={simulated && t.id !== 'entry' && t.id !== 'hedge' ? 'Disponible al operar en real o desde los controles simulados' : undefined}
                onClick={() => selectTool(t.id)}
                disabled={submitting || (simulated && t.id !== 'entry' && t.id !== 'hedge')}
                className={`py-2 px-1 text-xs font-medium flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                  active
                    ? 'bg-cool-soft text-cool'
                    : 'text-muted hover:text-ink hover:bg-paper-2'
                }`}
              >
                <Icon size={13} className="hidden sm:block" aria-hidden="true" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>}

        {/* Boleta de Entrada con pie fijo siempre visible */}
        {snapshot ? (
          <EntryTicket
            symbol={symbol}
            livePrice={livePrice}
            priceTime={priceTime}
            snapshot={snapshot}
            clock={clock}
            active={currentTab === 'entry'}
            pickedChartPrice={pickedChartPrice}
            chartDraft={chartDraft}
            clearChartDraft={clearChartDraft}
            publish={onEstimate}
            position={position}
            onSwitchTab={onTabChange}
            onCloseTarget={onCloseTarget}
            onManual={onManual}
            occupied={!!position || !!snapshot.working_entries?.some(e => e.symbol === symbol)}
          />
        ) : (
          currentTab === 'entry' && (
            <div className="p-3 text-xs text-accent">Esperando la configuración del motor…</div>
          )
        )}

        {/* Herramientas secundarias (Proteger, Desmonte, Auto-TP) */}
        {currentTab !== 'entry' && (
          <div className="ticket-scroll-body terminal-scroll space-y-3 text-xs">
            {simulated && (
              <p className="rounded-pill border border-rule bg-paper-3 px-2.5 py-1.5 leading-relaxed text-muted">
                Simulación: protección, recompras y TP se gestionan en la cartera virtual.
              </p>
            )}
            {feedback && (
              <div
                role="status"
                className={`px-3 py-2 rounded-pill border flex items-start gap-2 ${
                  feedback.type === 'ok'
                    ? 'bg-ok-soft border-ok text-ok'
                    : 'bg-bad-soft border-bad text-bad'
                }`}
              >
                {feedback.type === 'ok' ? (
                  <CheckCircle2 size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <span className="leading-snug text-ink">{feedback.text}</span>
              </div>
            )}

          {/* ── TAB 2: PROTEGER POSICIÓN ── */}
          {currentTab === 'protect' && (
            <div className="space-y-3.5">
              <h2 className="text-sm font-medium text-ink">
                Proteger posición <span className="measured text-cool ml-1">{symbol}</span>
              </h2>
              <p className="text-muted leading-relaxed">
                Coloca recompras límite y una cobertura contraria STOP_MARKET. La pérdida puede superar el riesgo estimado.
              </p>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="prot-risk" className="text-muted block mb-1">
                    Riesgo cuenta (%)
                  </label>
                  <input
                    id="prot-risk"
                    type="number"
                    step="any"
                    value={protRiskPct}
                    onChange={(e) => setProtRiskPct(e.target.value)}
                    className="console-input measured w-full px-3 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor="prot-dist" className="text-muted block mb-1">
                    Distancia recompras (%)
                  </label>
                  <input
                    id="prot-dist"
                    type="number"
                    step="any"
                    value={protDistPct}
                    onChange={(e) => setProtDistPct(e.target.value)}
                    className="console-input measured w-full px-3 py-1.5"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-muted">Recompras</span>
                  {[0, 1, 2].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setProtRecompras(n)}
                      className={`w-7 h-7 rounded-chip measured border transition-colors cursor-pointer ${
                        protRecompras === n
                          ? 'bg-cool-soft border-cool text-cool'
                          : 'bg-paper-3 border-rule text-muted hover:text-ink'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <select
                  aria-label="Tipo de precio gatillo"
                  value={workingType}
                  onChange={(e) => setWorkingType(e.target.value as 'MARK_PRICE' | 'CONTRACT_PRICE')}
                  className="console-input px-2.5 py-1.5"
                >
                  <option value="MARK_PRICE">Mark Price</option>
                  <option value="CONTRACT_PRICE">Last Price</option>
                </select>
              </div>

              <ExitControls count={protRecompras} value={protExits} onChange={setProtExits} />
              <button
                type="button"
                disabled={!engineOnline}
                onClick={handlePreviewProtection}
                className="btn-quiet w-full"
              >
                Calcular plan de protección
              </button>

              {protError && (
                <div className="p-2.5 rounded-pill bg-bad-soft border border-bad text-bad">
                  {protError}
                </div>
              )}

              {protPreview && (
                <div className="console-well p-3 space-y-2">
                  {protPreview.levels.map((l, i) => (
                    <div key={i} className="flex justify-between">
                      <span className="text-muted">{l.tag}</span>
                      <span className="measured text-ink">
                        {l.qty} @ {l.price}
                      </span>
                    </div>
                  ))}
                  <div className="pt-2 border-t border-rule flex justify-between">
                    <span className="text-muted">Gatillo (${protPreview.risk_usd})</span>
                    <span className="measured text-accent">{protPreview.trigger_price}</span>
                  </div>
                  {protPreview.valid && !protPreview.clean_tp && (
                    <p className="text-accent">
                      TP automático 1:1.5 no viable para este plan. La cobertura no garantiza que exista un TP.
                    </p>
                  )}
                  <ExitPreview plan={protPreview} />
                  {!protectionCurrent && <p className="text-accent">Vuelve a calcular para aplicar los cambios.</p>}
                  {protPreview.errors.length > 0 && (
                    <div className="text-bad space-y-0.5">
                      {protPreview.errors.map((e, i) => (
                        <p key={i}>{e}</p>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={!engineOnline || !snapshot?.fresh || !protectionCurrent || !protPreview.valid || submitting}
                    onClick={handlePlaceProtection}
                    className="btn-primary w-full mt-2"
                  >
                    {submitting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                    <span>{snapshot?.dry_run ? 'Simular protección' : 'Activar protección'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ── TAB 3: DESMONTE DE COBERTURA ── */}
          {currentTab === 'hedge' && (
            <div className="space-y-3.5">
              <h2 className="text-sm font-medium text-ink">
                Desmonte de cobertura <span className="measured text-accent ml-1">{symbol}</span>
              </h2>

              <div>
                <span className="text-muted block mb-1.5">Posición a desmontar</span>
                <div className="grid grid-cols-2 gap-1.5 p-1 bg-paper-3 rounded-pill border border-rule">
                  <button
                    type="button"
                    onClick={() => setHedgeLado('short')}
                    className={`py-1.5 rounded-chip font-medium border transition-colors cursor-pointer ${
                      hedgeLado === 'short'
                        ? 'bg-bad-soft border-bad text-bad'
                        : 'border-transparent text-muted hover:text-ink'
                    }`}
                  >
                    Cerrar Short
                  </button>
                  <button
                    type="button"
                    onClick={() => setHedgeLado('long')}
                    className={`py-1.5 rounded-chip font-medium border transition-colors cursor-pointer ${
                      hedgeLado === 'long'
                        ? 'bg-ok-soft border-ok text-ok'
                        : 'border-transparent text-muted hover:text-ink'
                    }`}
                  >
                    Cerrar Long
                  </button>
                </div>
              </div>

              <div>
                <div className="flex justify-between mb-1.5">
                  <span className="text-muted">Porcentaje inicial</span>
                  <span className="measured text-cool">
                    Distancia {hedgePct === 5 ? '1.50x' : '1.20x'}
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  {([5, 10, 25, 50, 100] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setHedgePct(p)}
                      className={`py-1.5 rounded-chip measured border transition-colors cursor-pointer ${
                        hedgePct === p
                          ? 'bg-cool-soft border-cool text-cool'
                          : 'bg-paper-3 border-rule text-muted hover:text-ink'
                      }`}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <div className="flex justify-between mb-1">
                    <label htmlFor="hedge-start" className="text-muted">
                      Precio inicio
                    </label>
                    {livePrice && (
                      <button
                        type="button"
                        onClick={() => setHedgeStartPrice(String(livePrice))}
                        className="console-link text-xs cursor-pointer"
                      >
                        Actual
                      </button>
                    )}
                  </div>
                  <input
                    id="hedge-start"
                    type="number"
                    step="any"
                    value={hedgeStartPrice}
                    onChange={(e) => setHedgeStartPrice(e.target.value)}
                    className="console-input measured w-full px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor="hedge-maxloss" className="text-muted block mb-1">
                    Pérdida máx. (USD)
                  </label>
                  <input
                    id="hedge-maxloss"
                    type="number"
                    step="1"
                    value={hedgeMaxLoss}
                    onChange={(e) => setHedgeMaxLoss(e.target.value)}
                    className="console-input measured w-full px-2.5 py-1.5"
                  />
                </div>
              </div>

              <button
                type="button"
                disabled={!engineOnline}
                onClick={handlePreviewHedge}
                className="btn-quiet w-full"
              >
                Simular grilla y SL conservador
              </button>

              {hedgeError && (
                <div className="p-2.5 rounded-pill bg-bad-soft border border-bad text-bad">
                  {hedgeError}
                </div>
              )}

              {hedgePreview && (
                <div className="console-well p-3 space-y-2">
                  <div className="flex justify-between">
                    <span className="text-muted">Distancia grilla</span>
                    <span className="measured text-ink">
                      {hedgePreview.new_dist.toFixed(2)}% ({hedgePreview.total_cerrar_pct}%)
                    </span>
                  </div>
                  <div className="space-y-1 pt-1.5 border-t border-rule">
                    {hedgePreview.orders.map((o) => (
                      <div key={o.level} className="flex justify-between">
                        <span className={o.valid ? 'text-muted' : 'text-bad'}>
                          Nivel #{o.level}
                        </span>
                        <span className={`measured ${o.valid ? 'text-ink' : 'text-bad'}`}>
                          {o.cantidad} @ {o.precio}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="pt-1.5 border-t border-rule flex justify-between">
                    <span className="text-muted">SL conservador</span>
                    <span className="measured text-bad">
                      {hedgePreview.sl_price ?? 'Inválido'}
                    </span>
                  </div>
                  {hedgePreview.errors.length > 0 && (
                    <div className="text-bad space-y-0.5">
                      {hedgePreview.errors.map((e, i) => (
                        <p key={i}>{e}</p>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={!engineOnline || !snapshot?.fresh || !hedgePreview.valid || submitting}
                    onClick={handleStartHedge}
                    className="btn-primary w-full mt-2"
                  >
                    {submitting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                    <span>
                      {snapshot?.dry_run ? 'Simular desmonte' : 'Ejecutar grilla de desmonte'}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ── TAB 4: AUTO-TP ── */}
          {currentTab === 'tp' && (
            <div className="space-y-3.5">
              <h2 className="text-sm font-medium text-ink">
                Take Profit automático <span className="measured text-ok ml-1">{symbol}</span>
              </h2>
              <p className="text-muted leading-relaxed">
                Mantiene sincronizada la orden Limit de cierre al porcentaje elegido si cambia el precio promedio o el tamaño.
              </p>

              <div>
                <label htmlFor="tp-pct" className="text-muted block mb-1.5">
                  Porcentaje de Take Profit (%)
                </label>
                <input
                  id="tp-pct"
                  type="number"
                  step="0.25"
                  value={tpPct}
                  onChange={(e) => setTpPct(e.target.value)}
                  className="console-input measured w-full px-3 py-1.5"
                />
                <div className="flex gap-1.5 mt-2">
                  {['1', '1.5', '2', '3', '5'].map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setTpPct(p)}
                      className={`flex-1 py-1.5 rounded-chip measured border transition-colors cursor-pointer ${
                        tpPct === p
                          ? 'bg-ok-soft border-ok text-ok'
                          : 'bg-paper-3 border-rule text-muted hover:text-ink'
                      }`}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              </div>

              {estTpPrice && singleLeg && (
                <dl className="console-well divide-y divide-rule overflow-hidden">
                  <div className="px-3 py-2 flex justify-between">
                    <dt className="text-muted">Posición ({singleLeg.side})</dt>
                    <dd className="measured text-ink">
                      {singleLeg.amount} @ {singleLeg.entryPrice}
                    </dd>
                  </div>
                  <div className="px-3 py-2 flex justify-between">
                    <dt className="text-muted">Precio objetivo</dt>
                    <dd className="measured text-ok">{estTpPrice.toPrecision(6)}</dd>
                  </div>
                </dl>
              )}

              {tpError && (
                <div className="p-2.5 rounded-pill bg-bad-soft border border-bad text-bad">
                  {tpError}
                </div>
              )}

              <button
                type="button"
                disabled={blocked || !singleLeg || submitting}
                onClick={handleStartTp}
                className="btn-primary w-full"
              >
                {submitting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                <span>{snapshot?.dry_run ? 'Simular Auto-TP' : 'Activar Auto-TP'}</span>
              </button>
            </div>
          )}
          </div>
        )}
      </div>

    </>
  );
}
