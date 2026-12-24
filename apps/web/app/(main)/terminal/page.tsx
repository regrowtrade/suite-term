'use client';

import { Suspense, useMemo, useState, useEffect, useCallback, useSyncExternalStore } from 'react';
import { useSearchParams } from 'next/navigation';
import { Search, CandlestickChart, RefreshCw } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi } from '@/app/lib/engineClient';
import {
  PriceLadderChart,
  ChartPriceLineSpec,
  PriceLineRole,
} from '@/components/terminal/PriceLadderChart';
import { LivePositionsPanel, WorkspaceTab } from '@/components/terminal/LivePositionsPanel';
import { ActionWorkspace } from '@/components/terminal/ActionWorkspace';
import { KpiCardSkeleton, Skeleton } from '@/components/ui/Skeleton';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { SafetyCenter } from '@/components/terminal/SafetyCenter';
import type { SafetyTarget } from '@/app/lib/engineClient';

const QUICK_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT'];

const CHART_STORAGE_KEY = 'regrow.terminal.showChart';
const chartListeners = new Set<() => void>();

function subscribeChartPref(listener: () => void) {
  chartListeners.add(listener);
  return () => {
    chartListeners.delete(listener);
  };
}

function getChartPrefSnapshot() {
  try {
    return window.localStorage.getItem(CHART_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

const ROLE_CHIP: Record<PriceLineRole, string> = {
  ok: 'chip-ok',
  bad: 'chip-bad',
  accent: 'chip-accent',
  cool: 'chip-cool',
};

function TerminalContent() {
  const searchParams = useSearchParams();
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const [entryToReview, setEntryToReview] = useState<NonNullable<typeof snapshot>['pending_entries'][number] | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [target, setTarget] = useState<SafetyTarget | null>(null);

  async function confirmEntryReview() {
    if (!entryToReview) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
      await engineApi.resolveEntry(entryToReview.client_id, snapshot?.safety.context);
      setEntryToReview(null);
      await refreshSnapshot();
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : 'No se pudo confirmar la revisión.');
      setEntryToReview(null);
    } finally {
      setReviewBusy(false);
    }
  }

  const showChart = useSyncExternalStore(
    subscribeChartPref,
    getChartPrefSnapshot,
    () => false
  );

  const toggleChart = () => {
    const next = !showChart;
    try {
      window.localStorage.setItem(CHART_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    chartListeners.forEach((fn) => fn());
  };

  const paramSym = searchParams.get('symbol');
  const normalizedParam = paramSym
    ? paramSym.toUpperCase().endsWith('USDT')
      ? paramSym.toUpperCase()
      : `${paramSym.toUpperCase()}USDT`
    : null;

  const [symbol, setSymbol] = useState(normalizedParam || 'BTCUSDT');
  const [symbolInput, setSymbolInput] = useState(normalizedParam || 'BTCUSDT');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('entry');
  const [ticker, setTicker] = useState<{ symbol: string; price: number; time: number } | null>(null);
  const [clock, setClock] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const age = ticker?.symbol === symbol && clock && ticker.time <= clock + 1500
    ? Math.max(0, Math.floor((clock - ticker.time) / 1000)) : null;
  const tickerPrice = ticker && age !== null && age < 10 ? ticker.price : null;
  const [refreshingTicker, setRefreshingTicker] = useState(false);
  const [pickedChartPrice, setPickedChartPrice] = useState<number | null>(null);
  const [preview, setPreview] = useState<{ symbol: string; lines: ChartPriceLineSpec[] } | null>(null);
  const updatePreviewLines = useCallback((lines: ChartPriceLineSpec[]) => {
    setPreview({ symbol, lines });
  }, [symbol]);

  useEffect(() => {
    if (normalizedParam) {
      queueMicrotask(() => {
        setSymbol(normalizedParam);
        setSymbolInput(normalizedParam);
        setPickedChartPrice(null);
        setPreview(null);
      });
    }
  }, [normalizedParam]);

  const currentPosition = useMemo(
    () => snapshot?.positions.find((p) => p.symbol === symbol) || null,
    [snapshot, symbol]
  );

  // Precio ligero bajo demanda cuando el gráfico está oculto (1 petición ticker, 0 WebSocket de velas)
  const fetchLightweightPrice = useCallback(
    async (targetSym: string) => {
      if (!engineOnline) return;
      setRefreshingTicker(true);
      try {
        const res = await engineApi.getTicker(targetSym);
        if (Number.isFinite(res.price) && res.price > 0) {
          if (res.symbol === targetSym) setTicker(res);
        }
      } catch {
        // Silent fallback if engine offline or symbol invalid
      } finally {
        setRefreshingTicker(false);
      }
    },
    [engineOnline]
  );

  useEffect(() => {
    if (showChart || !engineOnline) return;
    let cancelled = false;
    const update = () => engineApi
      .getTicker(symbol)
      .then((res) => {
        if (!cancelled && res.symbol === symbol && Number.isFinite(res.price) && res.price > 0) {
          setTicker(old => old?.symbol === symbol && old.time > res.time ? old : res);
        }
      })
      .catch(() => {
        // Ignore
      });
    void update();
    const timer = setInterval(update, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [symbol, showChart, engineOnline]);

  const livePrice = engineOnline ? tickerPrice : null;

  const openPositionsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of snapshot?.positions || []) {
      if (p.long || p.short) map.set(p.symbol, p.unrealizedProfit);
    }
    return map;
  }, [snapshot]);

  const tickerSymbols = useMemo(() => {
    const open = (snapshot?.positions || []).map((p) => p.symbol);
    return Array.from(new Set([...open, ...QUICK_SYMBOLS]));
  }, [snapshot]);

  const chartLines = useMemo(() => {
    const lines: ChartPriceLineSpec[] = [];
    if (currentPosition?.long) {
      lines.push({
        price: currentPosition.long.entryPrice,
        title: `LONG (${currentPosition.long.amount})`,
        role: 'ok',
        lineWidth: 2,
      });
    }
    if (currentPosition?.short) {
      lines.push({
        price: currentPosition.short.entryPrice,
        title: `SHORT (${currentPosition.short.amount})`,
        role: 'bad',
        lineWidth: 2,
      });
    }
    if (currentPosition?.protection) {
      const exits = currentPosition.protection.exit_strategy;
      lines.push({
        price: currentPosition.protection.trigger_price,
        title: currentPosition.protection.confirmed && engineOnline && snapshot?.fresh ? 'Cobertura confirmada' : 'Cobertura sin verificar',
        dashed: !currentPosition.protection.confirmed || !engineOnline || !snapshot?.fresh,
        role: 'accent',
        lineWidth: 2,
      });
      if (exits?.target && exits.target !== currentPosition.protection.trigger_price) {
        lines.push({ price: exits.target, title: 'Cobertura propuesta', role: 'cool', dashed: true });
      }
      if (exits?.break_even && exits.remaining) {
        lines.push({ price: exits.break_even, title: 'BE estimado', role: 'ok', dashed: true });
      }
      if (currentPosition.protection.avg_price) {
        lines.push({
          price: currentPosition.protection.avg_price,
          title: 'Promedio plan',
          role: 'cool',
          dashed: true,
        });
      }
    }
    if (currentPosition?.hedge?.sl_price) {
      lines.push({
        price: currentPosition.hedge.sl_price,
        title: currentPosition.hedge.sl_confirmed && engineOnline && snapshot?.fresh ? 'SL desmonte' : 'SL sin verificar',
        dashed: !currentPosition.hedge.sl_confirmed || !engineOnline || !snapshot?.fresh,
        role: 'bad',
        lineWidth: 2,
      });
    }
    if (currentPosition?.tp && currentPosition.tp.entry_price) {
      const offset =
        currentPosition.tp.side === 'LONG'
          ? 1 + currentPosition.tp.take_profit / 100
          : 1 - currentPosition.tp.take_profit / 100;
      lines.push({
        price: currentPosition.tp.entry_price * offset,
        title:
          currentPosition.tp.mode === 'clean'
            ? 'TP 1:1.5'
            : `TP ${currentPosition.tp.take_profit.toFixed(1)}%`,
        role: 'ok',
        dashed: true,
      });
    }
    return preview?.symbol === symbol ? [...lines, ...preview.lines] : lines;
  }, [currentPosition, preview, symbol, engineOnline, snapshot?.fresh]);

  const applySymbol = (raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean) return;
    const normalized = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    setSymbol(normalized);
    setSymbolInput(normalized);
    setTicker(null);
    setPickedChartPrice(null);
    setPreview(null);
  };

  const handlePositionAction = (sym: string, tab: WorkspaceTab) => {
    setSymbol(sym);
    setSymbolInput(sym);
    setActiveTab(tab);
    if (sym !== symbol) setPickedChartPrice(null);
    setPreview(null);
  };

  const acc = snapshot?.account;
  const usedPct = acc && acc.marginBalance > 0 ? acc.initialMargin / acc.marginBalance * 100 : null;
  const uPnl = acc?.unrealizedProfit ?? 0;

  const formattedLive =
    livePrice !== null
      ? livePrice < 1
        ? livePrice.toPrecision(6)
        : livePrice.toLocaleString(undefined, { maximumFractionDigits: 4 })
      : null;

  return (
    <div className="space-y-4">
      <SafetyCenter target={target} onTarget={setTarget} clock={clock} />
      {snapshot?.working_entries?.map(entry => (
        <div key={entry.client_id} className="console-panel p-3 text-xs">
          {entry.symbol} · {entry.status === 'NEW' ? 'Entrada aceptada' : 'Ejecución parcial'} · Ejecutado {entry.executed} de {entry.quantity}.
          {' '}Para cancelar el saldo pendiente, abre Emergencia.
        </div>
      ))}
      {snapshot?.pending_entries.map((entry) => (
        <div key={entry.client_id} className="console-panel border-accent p-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm text-ink">
              {entry.symbol}: {entry.status === 'REVIEW' ? 'revisión manual requerida en Binance' : 'entrada pendiente de confirmación'}
            </p>
            <p className="text-xs text-muted break-all">ID de la orden: {entry.client_id}</p>
          </div>
          {entry.status === 'REVIEW' && (
            <button type="button" className="btn-quiet" onClick={() => setEntryToReview(entry)}>
              Confirmar revisión
            </button>
          )}
        </div>
      ))}
      {reviewError && <p role="alert" className="text-sm text-bad">{reviewError}</p>}
      <ConfirmModal
        isOpen={entryToReview !== null}
        title={`Confirmar revisión de ${entryToReview?.symbol ?? ''}`}
        description="Comprueba en Binance la entrada, la posición y las órdenes de protección. Confirma solo cuando hayas resuelto cualquier exposición pendiente. Esto desbloquea nuevas entradas y no envía órdenes."
        variant="warning"
        loading={reviewBusy}
        onClose={() => setEntryToReview(null)}
        onConfirm={confirmEntryReview}
      />
      {/* JOINED CONSOLE TELEMETRY STRIP */}
      <div className="console-panels grid-cols-2 lg:grid-cols-4">
        <div className="px-4 py-3.5">
          <p className="text-xs font-medium text-muted">Balance Futures</p>
          <p className="reading-lg text-xl sm:text-2xl text-ink mt-1">
            {acc
              ? `$${acc.walletBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : '—'}
          </p>
          <p className="text-xs text-muted mt-1">USDT en billetera</p>
        </div>

        <div className="px-4 py-3.5 flex flex-col justify-between">
          <div>
            <p className="text-xs font-medium text-muted">Margen disponible</p>
            <p className="reading-lg text-xl sm:text-2xl text-ink mt-1">
              {acc
                ? `$${acc.availableBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : '—'}
            </p>
          </div>
          <div className="flex items-center gap-2 mt-2">
            <div className="flex-1 h-1 bg-paper-3 overflow-hidden">
              <div
                className={`h-full ${
                  (usedPct ?? 0) > 70 ? 'bg-bad' : (usedPct ?? 0) > 40 ? 'bg-accent' : 'bg-cool'
                }`}
                style={{ width: `${Math.min(100, usedPct ?? 0)}%` }}
              />
            </div>
            <span className="measured text-xs text-muted">{usedPct?.toFixed(0) ?? '—'}% uso</span>
          </div>
        </div>

        <div
          className={`px-4 py-3.5 ${
            engineOnline && acc && uPnl > 0
              ? 'row-ok'
              : engineOnline && acc && uPnl < 0
                ? 'row-bad'
                : ''
          }`}
        >
          <p className="text-xs font-medium text-muted">PnL no realizado</p>
          <p
            className={`reading-lg text-xl sm:text-2xl mt-1 ${
              uPnl > 0 ? 'text-ok' : uPnl < 0 ? 'text-bad' : 'text-ink-2'
            }`}
          >
            {acc ? `${uPnl >= 0 ? '+' : ''}$${uPnl.toFixed(2)}` : '—'}
          </p>
          <p className="text-xs text-muted mt-1">Flotante en posiciones abiertas</p>
        </div>

        <div className="px-4 py-3.5">
          <p className="text-xs font-medium text-muted">Automatizaciones activas</p>
          <p className="reading-lg text-xl sm:text-2xl text-cool mt-1">
            {snapshot
              ? `${snapshot.active_counts.protections} / ${snapshot.active_counts.hedges} / ${snapshot.active_counts.tp_monitors}`
                : '—'}
          </p>
          <p className="text-xs text-muted mt-1">Protecciones / desmontes / Auto-TP</p>
        </div>
      </div>

      {/* TICKER STRIP + ON-DEMAND CHART TOGGLE */}
      <div className="console-panel px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <span className={`text-xs ${livePrice ? 'text-muted' : 'text-accent'}`}>
          Último: {ticker?.symbol === symbol ? ticker.price : '—'} ({age === null ? 'sin datos' : `${age} s`})
          {!livePrice && ' / Entrada bloqueada'}
          {currentPosition?.markPrice != null && ` / Mark: ${currentPosition.markPrice} (${engineOnline && snapshot?.fresh && snapshot.as_of && clock ? `${Math.max(0, Math.floor((clock - snapshot.as_of) / 1000))} s` : 'sin verificar'})`}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              applySymbol(symbolInput);
            }}
            className="flex items-center gap-2"
          >
            <div className="relative">
              <Search
                size={13}
                aria-hidden="true"
                className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
              />
              <input
                type="text"
                aria-label="Buscar símbolo"
                value={symbolInput}
                onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
                placeholder="BTCUSDT"
                className="console-input measured pl-8 pr-3 py-1.5 w-36"
              />
            </div>
            <button type="submit" className="btn-quiet min-h-[34px] px-3">
              Abrir par
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            {tickerSymbols.map((s) => {
              const hasPos = openPositionsMap.has(s);
              const posPnl = openPositionsMap.get(s) ?? 0;
              const active = symbol === s;
              return (
                <button
                  key={s}
                  type="button"
                  onClick={() => applySymbol(s)}
                  className={`px-2.5 py-1 rounded-chip text-xs border transition-colors flex items-center gap-1.5 cursor-pointer ${
                    active
                      ? 'bg-cool-soft border-cool text-cool'
                      : hasPos
                        ? 'bg-paper-3 border-rule-2 text-ink hover:border-muted'
                        : 'bg-paper-3 border-rule text-muted hover:text-ink hover:border-rule-2'
                  }`}
                >
                  <span className="measured">{s.replace('USDT', '')}</span>
                  {hasPos && (
                    <span className={`measured text-[11px] ${posPnl >= 0 ? 'text-ok' : 'text-bad'}`}>
                      {posPnl >= 0 ? '+' : ''}
                      {posPnl.toFixed(1)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Toggle gráfico bajo demanda */}
        <button
          type="button"
          onClick={toggleChart}
          aria-pressed={showChart}
          className={`px-3 py-1.5 rounded-pill text-xs font-medium border transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
            showChart
              ? 'bg-cool-soft border-cool text-cool'
              : 'bg-paper-3 border-rule-2 text-ink-2 hover:text-ink hover:border-muted'
          }`}
          title={
            showChart
              ? 'Ocultar gráfico y desconectar stream de velas para ahorrar recursos'
              : 'Mostrar gráfico de velas y escalera visual bajo demanda'
          }
        >
          <CandlestickChart size={14} aria-hidden="true" />
          <span>{showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'}</span>
        </button>
      </div>

      {/* GRID PRINCIPAL: Posiciones (y gráfico solo si el usuario lo activa) | Consola de ejecución */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        <div className="xl:col-span-8 space-y-4 min-w-0">
          {showChart ? (
            <PriceLadderChart
              key={symbol}
              symbol={symbol}
              priceLines={chartLines}
              onLastPrice={(sym, price, time) => { if (sym === symbol) setTicker({ symbol: sym, price, time }); }}
              onSelectPrice={setPickedChartPrice}
            />
          ) : (
            /* Tira compacta de referencia y escalera numérica (0 WebSocket de velas) */
            <div className="console-panel px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="measured text-sm text-ink">{symbol}</span>
                {formattedLive ? (
                  <span className="chip chip-ok measured">${formattedLive}</span>
                ) : (
                  <span className="chip text-muted">Precio sin cargar</span>
                )}
                {engineOnline && (
                  <button
                    type="button"
                    disabled={refreshingTicker}
                    onClick={() => void fetchLightweightPrice(symbol)}
                    className="p-1 rounded-chip border border-rule bg-paper-3 text-muted hover:text-ink hover:border-rule-2 transition-colors cursor-pointer disabled:opacity-50"
                    title="Actualizar precio actual"
                    aria-label="Actualizar precio actual"
                  >
                    <RefreshCw
                      size={12}
                      aria-hidden="true"
                      className={refreshingTicker ? 'animate-spin text-cool' : ''}
                    />
                  </button>
                )}
              </div>

              {chartLines.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {chartLines.map((l, idx) => {
                    const distPct =
                      livePrice && livePrice > 0
                        ? ((l.price - livePrice) / livePrice) * 100
                        : null;
                    return (
                      <span key={`${l.title}-${idx}`} className={`chip ${ROLE_CHIP[l.role]}`}>
                        <span>{l.title}</span>
                        <span className="measured text-ink">
                          {l.price < 1
                            ? l.price.toPrecision(6)
                            : l.price.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                        </span>
                        {distPct !== null && (
                          <span className="measured">
                            ({distPct >= 0 ? '+' : ''}
                            {distPct.toFixed(2)}%)
                          </span>
                        )}
                      </span>
                    );
                  })}
                </div>
              ) : (
                <span className="text-xs text-muted">
                  Modo ligero activo (sin stream de velas). Usa «Mostrar gráfico» cuando quieras verlo.
                </span>
              )}
            </div>
          )}

          <LivePositionsPanel
            key={snapshot?.safety.context}
            onCloseTarget={setTarget}
            selectedSymbol={symbol}
            onSelectSymbol={(s) => applySymbol(s)}
            onAction={handlePositionAction}
          />
        </div>

        <div className="xl:col-span-4 min-w-0 xl:sticky xl:top-20">
          <ActionWorkspace
            key={`${symbol}:${snapshot?.safety.context}`}
            symbol={symbol}
            livePrice={livePrice}
            pickedChartPrice={pickedChartPrice}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            position={currentPosition}
            onPreviewLinesChange={updatePreviewLines}
          />
        </div>
      </div>
    </div>
  );
}

export default function TerminalPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4">
          <div className="console-panels grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <KpiCardSkeleton key={i} />
            ))}
          </div>
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            <Skeleton className="xl:col-span-8 h-[320px]" />
            <Skeleton className="xl:col-span-4 h-[460px]" />
          </div>
        </div>
      }
    >
      <TerminalContent />
    </Suspense>
  );
}
