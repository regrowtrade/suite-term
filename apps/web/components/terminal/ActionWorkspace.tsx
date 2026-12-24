'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import {
  PlusCircle,
  Shield,
  Layers,
  Target,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Zap,
} from 'lucide-react';
import {
  engineApi,
  EntryPlanPreview,
  ExitOptions,
  ProtectionPlanPreview,
  HedgePlanPreview,
  PositionGroup,
} from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { ChartPriceLineSpec } from './PriceLadderChart';
import { WorkspaceTab } from './LivePositionsPanel';
import { Switch } from '@/components/ui/Switch';
import { ConfirmModal } from '@/components/ui/ConfirmModal';

interface ActionWorkspaceProps {
  symbol: string;
  livePrice: number | null;
  pickedChartPrice: number | null;
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  position: PositionGroup | null;
  onPreviewLinesChange: (lines: ChartPriceLineSpec[]) => void;
}

const RISK_PRESETS = ['1', '2', '3', '5'];
const LEVERAGE_PRESETS = ['5', '10', '20', '50'];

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

function ExitPreview({ plan }: { plan: EntryPlanPreview | ProtectionPlanPreview }) {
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
  pickedChartPrice,
  activeTab,
  onTabChange,
  position,
  onPreviewLinesChange,
}: ActionWorkspaceProps) {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const cfg = snapshot?.config;
  const ctx = snapshot?.safety.context;
  const occupied = !!position || snapshot?.working_entries?.some(entry => entry.symbol === symbol);
  const blocked = !engineOnline || !snapshot?.fresh || !livePrice || !!occupied || snapshot.safety.entries ||
    snapshot.pending_entries.length > 0 || snapshot.safety.actions.some(a => ['PARTIAL', 'EXECUTING', 'REVIEW'].includes(a.status));
  const version = useRef(0);
  const sending = useRef(false);
  const hydratedCfgRef = useRef(false);
  const priceSeededSymbolRef = useRef<string | null>(null);

  // ── Nueva Entrada ──
  const [entryDir, setEntryDir] = useState<'LONG' | 'SHORT'>('LONG');
  const [orderType, setOrderType] = useState<'LIMIT' | 'MARKET'>('LIMIT');
  const [sizingMode, setSizingMode] = useState<'by_trigger' | 'by_size'>('by_trigger');
  const [entryPrice, setEntryPrice] = useState<string>('');
  const [triggerPrice, setTriggerPrice] = useState<string>('');
  const [marginUsdt, setMarginUsdt] = useState<string>('20');
  const [leverage, setLeverage] = useState<string>('10');
  const [entryRiskPct, setEntryRiskPct] = useState<string>(String(cfg?.risk_pct ?? 5));
  const [entryDistPct, setEntryDistPct] = useState<string>(String(cfg?.dist_pct ?? 3));
  const [entryRecompras, setEntryRecompras] = useState<number>(cfg?.num_recompras ?? 2);
  const [autoProtect, setAutoProtect] = useState<boolean>(true);
  const [entryExits, setEntryExits] = useState(exitsOff);
  const [protExits, setProtExits] = useState(exitsOff);
  const [workingType, setWorkingType] = useState<'MARK_PRICE' | 'CONTRACT_PRICE'>(
    cfg?.working_type ?? 'MARK_PRICE'
  );
  const [entryPreview, setEntryPreview] = useState<EntryPlanPreview | null>(null);
  const [entryError, setEntryError] = useState<string | null>(null);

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
  const [confirmLiveModeOpen, setConfirmLiveModeOpen] = useState(false);
  const [pendingOrderConfirm, setPendingOrderConfirm] = useState<{
    payload: Parameters<typeof engineApi.executeEntry>[0];
    preview: EntryPlanPreview;
  } | null>(null);

  useEffect(() => {
    if (!cfg || hydratedCfgRef.current) return;
    hydratedCfgRef.current = true;
    setEntryRiskPct(String(cfg.risk_pct));
    setEntryDistPct(String(cfg.dist_pct));
    setEntryRecompras(cfg.num_recompras);
    setProtRiskPct(String(cfg.risk_pct));
    setProtDistPct(String(cfg.dist_pct));
    setProtRecompras(cfg.num_recompras);
    setWorkingType(cfg.working_type);
  }, [cfg]);

  useEffect(() => {
    if (!livePrice || livePrice <= 0) return;
    if (priceSeededSymbolRef.current === symbol) return;
    priceSeededSymbolRef.current = symbol;
    setEntryPrice(String(livePrice));
    setHedgeStartPrice(String(livePrice));
    const defaultOffset = entryDir === 'LONG' ? 0.92 : 1.08;
    setTriggerPrice(Number((livePrice * defaultOffset).toPrecision(6)).toString());
  }, [symbol, livePrice, entryDir]);

  const [lastChartPick, setLastChartPick] = useState({ price: pickedChartPrice, activeTab, sizingMode });
  if (lastChartPick.price !== pickedChartPrice || lastChartPick.activeTab !== activeTab ||
      lastChartPick.sizingMode !== sizingMode) {
    setLastChartPick({ price: pickedChartPrice, activeTab, sizingMode });
    if (pickedChartPrice && activeTab === 'entry') {
      if (sizingMode === 'by_trigger') setTriggerPrice(String(pickedChartPrice));
      else setEntryPrice(String(pickedChartPrice));
    } else if (pickedChartPrice && activeTab === 'hedge') {
      setHedgeStartPrice(String(pickedChartPrice));
    }
  }

  const applyTriggerOffset = (pctOffset: number) => {
    const base = parseFloat(entryPrice) || livePrice || 0;
    if (base <= 0) return;
    const factor = entryDir === 'LONG' ? 1 - pctOffset / 100 : 1 + pctOffset / 100;
    setTriggerPrice(Number((base * factor).toPrecision(6)).toString());
  };

  const emitLines = useCallback(
    (lines: ChartPriceLineSpec[]) => {
      onPreviewLinesChange(lines);
    },
    [onPreviewLinesChange]
  );

  const buildEntryPayload = () => ({
    symbol,
    direction: entryDir,
    order_type: orderType,
    entry_price: orderType === 'LIMIT' ? parseFloat(entryPrice) || null : null,
    sizing_mode: sizingMode,
    risk_pct: parseFloat(entryRiskPct) || 0,
    trigger_price: sizingMode === 'by_trigger' ? parseFloat(triggerPrice) : undefined,
    margin_usdt: sizingMode === 'by_size' ? parseFloat(marginUsdt) : undefined,
    leverage: Number(leverage),
    dist_pct: parseFloat(entryDistPct) || 0,
    num_recompras: entryRecompras,
    auto_protect: autoProtect,
    trailing: autoProtect && entryExits.trailing,
    unload: autoProtect && entryRecompras > 0 && entryExits.unload,
    working_type: workingType,
  });

  const draft = JSON.stringify([activeTab, buildEntryPayload(), hedgeLado, hedgePct, hedgeStartPrice,
    hedgeMaxLoss, protRiskPct, protDistPct, protRecompras, protExits, blocked]);
  const [previousDraft, setPreviousDraft] = useState(draft);
  if (previousDraft !== draft) {
    setPreviousDraft(draft);
    setEntryPreview(null);
    setHedgePreview(null);
    setProtPreview(null);
    setPendingOrderConfirm(null);
  }
  useEffect(() => {
    version.current++;
    emitLines([]);
  }, [draft, emitLines]);

  function changeSide(side: 'LONG' | 'SHORT') {
    if (entryDir === side) return;
    setEntryDir(side);
    const base = orderType === 'LIMIT' ? Number(entryPrice) : livePrice;
    if (base) {
      const distance = Math.abs(base - Number(triggerPrice || base));
      const level = base + (side === 'LONG' ? -distance : distance);
      setTriggerPrice(level > 0 && distance > 0 ? String(Number(level.toPrecision(12))) : '');
    } else setTriggerPrice('');
  }

  const handlePreviewEntry = async () => {
    const seq = ++version.current;
    setEntryError(null);
    setFeedback(null);
    try {
      const payload = buildEntryPayload();
      const res = await engineApi.previewEntry(payload, ctx);
      if (seq !== version.current) return;
      checkExitSupport(payload, res);
      setEntryPreview(res);

      const lines: ChartPriceLineSpec[] = res.levels.map((lvl) => ({
        price: lvl.price,
        title: `Preview ${lvl.tag}`,
        role: 'cool',
        dashed: true,
      }));
      if (res.trigger_price > 0) {
        lines.push({
          price: res.trigger_price,
          title: 'Preview cobertura',
          role: 'accent',
          dashed: true,
          lineWidth: 2,
        });
      }
      if (res.clean_tp) {
        lines.push({
          price: res.clean_tp.price,
          title: 'Preview TP 1:1.5',
          role: 'ok',
          dashed: true,
        });
      }
      emitLines(lines);
    } catch (err) {
      if (seq !== version.current) return;
      setEntryPreview(null);
      setEntryError(err instanceof Error ? err.message : 'Error calculando entrada');
      emitLines([]);
    }
  };

  const executeEnableLiveBinance = async () => {
    setSubmitting(true);
    try {
      await engineApi.setDryRun(false, ctx);
      await refreshSnapshot();
      setFeedback({ type: 'ok', text: 'Modo real Binance activado. Ya puedes enviar órdenes reales.' });
    } catch (e) {
      setFeedback({
        type: 'err',
        text: e instanceof Error ? e.message : 'No se pudo cambiar a modo real',
      });
    } finally {
      setSubmitting(false);
      setConfirmLiveModeOpen(false);
    }
  };

  const submitEntryOrder = async (payload: Parameters<typeof engineApi.executeEntry>[0]) => {
    if (blocked || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    try {
      const res = await engineApi.executeEntry(payload, ctx);
      const order = res.order as { status?: string; executedQty?: string } | undefined;
      setFeedback({
        type: 'ok',
        text: res.dry_run
          ? `Plan simulado para ${symbol}. Sin ejecución ni apertura de posición.`
          : `${symbol} ${entryDir}: ${order?.status ?? 'pendiente de verificación'}. Ejecutado: ${order?.executedQty ?? '—'}.`,
      });
      await refreshSnapshot();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error ejecutando entrada',
      });
    } finally {
      sending.current = false;
      setSubmitting(false);
      setPendingOrderConfirm(null);
    }
  };

  const handleExecuteEntry = async () => {
    if (blocked || submitting || sending.current) return;
    const seq = ++version.current;
    setSubmitting(true);
    setEntryError(null);
    setFeedback(null);
    try {
      const inputs = buildEntryPayload();
      const preview = await engineApi.previewEntry(inputs, ctx);
      if (seq !== version.current) {
        setSubmitting(false);
        return;
      }
      const payload = { ...inputs, request_id: window.crypto.randomUUID(), plan_id: preview.plan_id };
      checkExitSupport(payload, preview);
      setEntryPreview(preview);
      if (!preview.valid) {
        setEntryError(preview.errors.join('. ') || 'Revisa los parámetros antes de enviar.');
        setSubmitting(false);
        return;
      }

      if (!snapshot?.dry_run) {
        setSubmitting(false);
        setPendingOrderConfirm({ payload, preview });
        return;
      }

      await submitEntryOrder(payload);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error ejecutando entrada',
      });
      setSubmitting(false);
    }
  };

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
        title: lvl.tag,
        role: 'cool',
        dashed: true,
      }));
      if (res.trigger_price > 0) {
        lines.push({
          price: res.trigger_price,
          title: 'Gatillo cobertura',
          role: 'accent',
          dashed: true,
          lineWidth: 2,
        });
      }
      if (res.clean_tp) {
        lines.push({
          price: res.clean_tp.price,
          title: 'Auto-TP 1:1.5',
          role: 'ok',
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
        title: `Grilla #${o.level} (${o.cantidad})`,
        role: 'cool',
        dashed: true,
      }));
      if (res.sl_price) {
        lines.push({
          price: res.sl_price,
          title: 'SL conservador',
          role: 'bad',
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

  const tabs: { id: WorkspaceTab; label: string; icon: typeof PlusCircle }[] = [
    { id: 'entry', label: 'Entrada', icon: PlusCircle },
    { id: 'protect', label: 'Proteger', icon: Shield },
    { id: 'hedge', label: 'Desmonte', icon: Layers },
    { id: 'tp', label: 'Auto-TP', icon: Target },
  ];

  return (
    <>
      <div className="console-panel overflow-hidden flex flex-col">
        {/* Segmented Console Tab Row (1px seams) */}
        <div
          role="tablist"
          aria-label="Herramientas de ejecución"
          className="grid grid-cols-4 border-b border-rule bg-paper-3 divide-x divide-rule"
        >
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  onTabChange(t.id);
                  setFeedback(null);
                  emitLines([]);
                }}
                className={`py-2.5 px-1.5 text-xs font-medium flex flex-col items-center gap-1 transition-colors cursor-pointer ${
                  active
                    ? 'bg-cool-soft text-cool'
                    : 'text-muted hover:text-ink hover:bg-paper-2'
                }`}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        <div className="p-4 space-y-4 text-xs">
          {engineOnline && snapshot?.dry_run && (
            <div className="px-3 py-2.5 rounded-pill bg-accent-soft border border-accent flex items-center justify-between gap-2">
              <span className="text-xs text-accent font-medium">
                Simulación activa (sin envío real)
              </span>
              <button
                type="button"
                onClick={() => setConfirmLiveModeOpen(true)}
                className="btn-primary min-h-[28px] px-2.5 text-xs"
              >
                Activar real
              </button>
            </div>
          )}

          {feedback && (
            <div
              role="status"
              className={`px-3 py-2.5 rounded-pill border flex items-start gap-2 ${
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

          {/* ── TAB 1: ENTRADA ── */}
          {activeTab === 'entry' && (
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-medium text-ink">
                  Boleta <span className="measured text-cool ml-1">{symbol}</span>
                </h2>
                <span className="chip measured">{leverage}x</span>
              </div>

              {/* LONG / SHORT */}
              <div className="grid grid-cols-2 gap-1.5 bg-paper-3 p-1 rounded-pill border border-rule">
                <button
                  type="button"
                  onClick={() => changeSide('LONG')}
                  className={`py-1.5 rounded-chip font-medium border transition-colors cursor-pointer ${
                    entryDir === 'LONG'
                      ? 'bg-ok-soft border-ok text-ok'
                      : 'border-transparent text-muted hover:text-ink'
                  }`}
                >
                  Long
                </button>
                <button
                  type="button"
                  onClick={() => changeSide('SHORT')}
                  className={`py-1.5 rounded-chip font-medium border transition-colors cursor-pointer ${
                    entryDir === 'SHORT'
                      ? 'bg-bad-soft border-bad text-bad'
                      : 'border-transparent text-muted hover:text-ink'
                  }`}
                >
                  Short
                </button>
              </div>

              {/* Tipo de orden y modo de cálculo */}
              <div className="grid grid-cols-2 gap-2">
                <div className="bg-paper-3 p-1 rounded-pill border border-rule grid grid-cols-2">
                  {(['LIMIT', 'MARKET'] as const).map((ot) => (
                    <button
                      key={ot}
                      type="button"
                      onClick={() => setOrderType(ot)}
                      className={`py-1 rounded-chip text-xs font-medium transition-colors cursor-pointer ${
                        orderType === ot
                          ? 'bg-paper-2 text-ink border border-rule-2'
                          : 'text-muted hover:text-ink border border-transparent'
                      }`}
                    >
                      {ot === 'LIMIT' ? 'Limit' : 'Market'}
                    </button>
                  ))}
                </div>
                <div className="bg-paper-3 p-1 rounded-pill border border-rule grid grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setSizingMode('by_trigger')}
                    className={`py-1 rounded-chip text-xs font-medium transition-colors cursor-pointer ${
                      sizingMode === 'by_trigger'
                        ? 'bg-cool-soft text-cool'
                        : 'text-muted hover:text-ink'
                    }`}
                  >
                    Por gatillo
                  </button>
                  <button
                    type="button"
                    onClick={() => setSizingMode('by_size')}
                    className={`py-1 rounded-chip text-xs font-medium transition-colors cursor-pointer ${
                      sizingMode === 'by_size'
                        ? 'bg-cool-soft text-cool'
                        : 'text-muted hover:text-ink'
                    }`}
                  >
                    Por margen
                  </button>
                </div>
              </div>

              {orderType === 'LIMIT' && (
                <div>
                  <div className="flex justify-between mb-1">
                    <label htmlFor="entry-price" className="text-muted font-medium">
                      Precio de entrada
                    </label>
                    {livePrice && (
                      <button
                        type="button"
                        onClick={() => setEntryPrice(String(livePrice))}
                        className="console-link measured text-xs cursor-pointer"
                      >
                        Actual {livePrice}
                      </button>
                    )}
                  </div>
                  <input
                    id="entry-price"
                    type="number"
                    step="any"
                    value={entryPrice}
                    onChange={(e) => setEntryPrice(e.target.value)}
                    className="console-input measured w-full px-3 py-1.5"
                  />
                </div>
              )}

              {sizingMode === 'by_trigger' ? (
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label
                      htmlFor="trigger-price"
                      className="text-muted font-medium flex items-center gap-1"
                    >
                      <Crosshair size={12} className="text-accent" aria-hidden="true" />
                      Gatillo de cobertura
                    </label>
                    <div className="flex gap-1">
                      {[4, 6, 8, 10].map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => applyTriggerOffset(pct)}
                          className="px-1.5 py-0.5 rounded-chip bg-paper-3 border border-rule hover:border-rule-2 measured text-[11px] text-ink-2 cursor-pointer transition-colors"
                        >
                          {entryDir === 'LONG' ? `-${pct}%` : `+${pct}%`}
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    id="trigger-price"
                    type="number"
                    step="any"
                    value={triggerPrice}
                    onChange={(e) => setTriggerPrice(e.target.value)}
                    placeholder="Clic en el gráfico o ingresa precio"
                    className="console-input measured w-full px-3 py-1.5 border-accent"
                  />
                </div>
              ) : (
                <div>
                  <label htmlFor="margin-usdt" className="text-muted font-medium block mb-1">
                    Margen inicial (USDT)
                  </label>
                  <input
                    id="margin-usdt"
                    type="number"
                    step="any"
                    value={marginUsdt}
                    onChange={(e) => setMarginUsdt(e.target.value)}
                    className="console-input measured w-full px-3 py-1.5"
                  />
                </div>
              )}

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label htmlFor="entry-risk" className="text-muted block mb-1">
                    Riesgo %
                  </label>
                  <input
                    id="entry-risk"
                    type="number"
                    step="any"
                    value={entryRiskPct}
                    onChange={(e) => setEntryRiskPct(e.target.value)}
                    className="console-input measured w-full px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor="entry-dist" className="text-muted block mb-1">
                    Distancia %
                  </label>
                  <input
                    id="entry-dist"
                    type="number"
                    step="any"
                    value={entryDistPct}
                    onChange={(e) => setEntryDistPct(e.target.value)}
                    className="console-input measured w-full px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor="entry-lev" className="text-muted block mb-1">
                    Apalanc.
                  </label>
                  <input
                    id="entry-lev"
                    type="number"
                    min={1}
                    max={125}
                    value={leverage}
                    onChange={(e) => setLeverage(e.target.value)}
                    className="console-input measured w-full px-2.5 py-1.5"
                  />
                </div>
              </div>

              {/* Presets compactos */}
              <div className="grid grid-cols-2 gap-2">
                <div className="flex items-center gap-1">
                  <span className="text-xs text-muted mr-0.5">Riesgo</span>
                  {RISK_PRESETS.map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setEntryRiskPct(r)}
                      className={`flex-1 py-1 rounded-chip measured text-[11px] border transition-colors cursor-pointer ${
                        entryRiskPct === r
                          ? 'bg-accent-soft border-accent text-accent'
                          : 'bg-paper-3 border-rule text-muted hover:text-ink'
                      }`}
                    >
                      {r}%
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1">
                  <span className="text-xs text-muted mr-0.5">Lev</span>
                  {LEVERAGE_PRESETS.map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      onClick={() => setLeverage(lv)}
                      className={`flex-1 py-1 rounded-chip measured text-[11px] border transition-colors cursor-pointer ${
                        leverage === lv
                          ? 'bg-cool-soft border-cool text-cool'
                          : 'bg-paper-3 border-rule text-muted hover:text-ink'
                      }`}
                    >
                      {lv}x
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-muted">Recompras</span>
                  {[0, 1, 2].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setEntryRecompras(n)}
                      className={`w-7 h-7 rounded-chip measured border transition-colors cursor-pointer ${
                        entryRecompras === n
                          ? 'bg-cool-soft border-cool text-cool'
                          : 'bg-paper-3 border-rule text-muted hover:text-ink'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <Switch
                  checked={autoProtect}
                  onChange={setAutoProtect}
                  label="Auto-proteger"
                  tone="cyan"
                />
              </div>

              {autoProtect && <ExitControls count={entryRecompras} value={entryExits}
                onChange={(next) => { setEntryExits(next); setEntryPreview(null); }} />}
              <div className="grid grid-cols-1 gap-2 pt-1">
                <button
                  type="button"
                  disabled={!engineOnline}
                  onClick={handlePreviewEntry}
                  className="btn-quiet w-full"
                >
                  Previsualizar plan y niveles
                </button>

                {occupied && <p className="text-accent">Hay una posición, entrada o protección en este par. Revisa su estado antes de abrir otra.</p>}
                <button
                  type="button"
                  disabled={blocked || submitting}
                  onClick={handleExecuteEntry}
                  className="btn-primary w-full"
                >
                  {submitting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  <span>
                    {snapshot?.dry_run
                      ? `Simular ${entryDir}`
                      : `Revisar ${entryDir} ${orderType}`}
                  </span>
                </button>
              </div>

              {entryError && (
                <div className="p-2.5 rounded-pill bg-bad-soft border border-bad text-bad">
                  {entryError}
                </div>
              )}

              {entryPreview && (
                <dl className="console-well divide-y divide-rule overflow-hidden">
                  <div className="px-3 py-2 flex justify-between gap-2">
                    <dt className="text-muted">Tamaño entrada</dt>
                    <dd className="measured text-ink">
                      {entryPreview.entry_qty} ({entryPreview.entry_margin}&nbsp;USDT)
                    </dd>
                  </div>
                  <div className="px-3 py-2 flex justify-between gap-2">
                    <dt className="text-muted">Stack y promedio</dt>
                    <dd className="measured text-ink-2">
                      {entryPreview.total_qty} @ {entryPreview.avg_price.toPrecision(6)}
                    </dd>
                  </div>
                  <div className="px-3 py-2 flex justify-between gap-2">
                    <dt className="text-muted">Gatillo cobertura</dt>
                    <dd className="measured text-accent">{entryPreview.trigger_price}</dd>
                  </div>
                  <div className="px-3 py-2 flex justify-between gap-2">
                    <dt className="text-muted">Riesgo efectivo</dt>
                    <dd className="measured text-bad">
                      ${entryPreview.risk_usd_effective} ({entryPreview.risk_pct}%)
                    </dd>
                  </div>
                  {entryPreview.clean_tp && (
                    <div className="px-3 py-2 flex justify-between gap-2">
                      <dt className="text-muted">Auto-TP 1:1.5</dt>
                      <dd className="measured text-ok">
                        {entryPreview.clean_tp.price.toPrecision(6)} (+{entryPreview.clean_tp.pct.toFixed(2)}%)
                      </dd>
                    </div>
                  )}
                  {entryPreview.valid && entryPreview.auto_protect && !entryPreview.clean_tp && (
                    <div className="p-2.5 text-accent">
                      TP automático 1:1.5 no viable para este plan. La cobertura no garantiza que exista un TP.
                    </div>
                  )}
                  <ExitPreview plan={entryPreview} />
                  {entryPreview.errors.length > 0 && (
                    <div className="p-2.5 text-bad bg-bad-soft space-y-0.5">
                      {entryPreview.errors.map((e, i) => (
                        <p key={i}>{e}</p>
                      ))}
                    </div>
                  )}
                </dl>
              )}
            </div>
          )}

          {/* ── TAB 2: PROTEGER POSICIÓN ── */}
          {activeTab === 'protect' && (
            <div className="space-y-3.5">
              <h2 className="text-sm font-medium text-ink">
                Proteger posición <span className="measured text-cool ml-1">{symbol}</span>
              </h2>
              <p className="text-muted leading-relaxed">
                Coloca recompras Limit escalonadas y la cobertura STOP_MARKET que congela la pérdida en el porcentaje elegido.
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
          {activeTab === 'hedge' && (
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
          {activeTab === 'tp' && (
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
                disabled={!engineOnline || submitting}
                onClick={handleStartTp}
                className="btn-primary w-full"
              >
                {submitting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                <span>{snapshot?.dry_run ? 'Simular Auto-TP' : 'Activar Auto-TP'}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* CONFIRMAR ORDEN REAL */}
      <ConfirmModal
        isOpen={pendingOrderConfirm !== null && !blocked}
        onClose={() => setPendingOrderConfirm(null)}
        onConfirm={() => {
          if (pendingOrderConfirm) {
            return submitEntryOrder(pendingOrderConfirm.payload);
          }
        }}
        loading={submitting}
        variant="live-order"
        title={`Confirmar ${pendingOrderConfirm?.preview.direction ?? ''} real`}
        description={`Cuenta ${snapshot?.safety.account}. La cobertura puede superar la posición antes de completar las recompras. No garantiza una pérdida máxima. Si cambia el precio de ejecución, verifica la protección residual.`}
        details={
          pendingOrderConfirm
            ? [
                {
                  label: 'Par y orden',
                  value: `${pendingOrderConfirm.preview.symbol} ${pendingOrderConfirm.preview.direction} ${pendingOrderConfirm.preview.order_type} ${pendingOrderConfirm.preview.leverage}x`,
                  tone: pendingOrderConfirm.preview.direction === 'LONG' ? 'emerald' : 'rose',
                },
                {
                  label: 'Entrada',
                  value: `${pendingOrderConfirm.preview.entry_qty} @ ${pendingOrderConfirm.preview.entry_price}`,
                },
                {
                  label: 'Gatillo cobertura',
                  value: `${pendingOrderConfirm.preview.trigger_price}`,
                  tone: 'amber',
                },
                {
                  label: 'Riesgo efectivo',
                  value: `$${pendingOrderConfirm.preview.risk_usd_effective} (${pendingOrderConfirm.preview.risk_pct}%)`,
                  tone: 'rose',
                },
                {
                  label: 'Auto-proteger',
                  value: pendingOrderConfirm.preview.auto_protect ? 'Activo' : 'Desactivado',
                  tone: pendingOrderConfirm.preview.auto_protect ? 'emerald' : 'amber',
                },
                ...(pendingOrderConfirm.preview.trailing ? [{
                  label: 'Trailing asistido',
                  value: '1,2R · ajuste manual de cobertura',
                  tone: 'amber' as const,
                }] : []),
                ...(pendingOrderConfirm.preview.unload ? [{
                  label: 'Descarga automática',
                  value: 'Break even estimado y rearme del grid',
                  tone: 'amber' as const,
                }] : []),
                ...(pendingOrderConfirm.preview.auto_protect && !pendingOrderConfirm.preview.clean_tp
                  ? [{
                      label: 'Auto-TP 1:1.5',
                      value: 'No viable; no se colocará automáticamente',
                      tone: 'amber' as const,
                    }]
                  : []),
              ]
            : []
        }
        confirmLabel={`Enviar ${pendingOrderConfirm?.preview.direction ?? ''} a Binance`}
        cancelLabel="Revisar"
      />

      {/* ACTIVAR MODO REAL */}
      <ConfirmModal
        isOpen={confirmLiveModeOpen}
        onClose={() => setConfirmLiveModeOpen(false)}
        onConfirm={executeEnableLiveBinance}
        loading={submitting}
        variant="warning"
        icon={<Zap size={18} aria-hidden="true" />}
        title="¿Activar modo real en Binance?"
        description="Las órdenes que confirmes se enviarán directamente a tu cuenta real de Binance Futures."
        confirmLabel="Activar modo real"
        cancelLabel="Seguir en simulación"
      />
    </>
  );
}
