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
import type { EntryEstimate, SafetyTarget } from '@/app/lib/engineClient';
import { amount, EntrySummary } from '@/components/terminal/EntrySummary';
import './terminal.css';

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
  const [entryToReview, setEntryToReview] = useState<{ client_id: string; symbol: string; context: string } | null>(null);
  if (entryToReview && (!engineOnline || snapshot?.safety.context !== entryToReview.context ||
      !snapshot.pending_entries.some(e => e.client_id === entryToReview.client_id && e.status === 'REVIEW'))) {
    setEntryToReview(null);
  }
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [target, setTarget] = useState<SafetyTarget | null>(null);

  async function confirmEntryReview() {
    if (!entryToReview) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
      await engineApi.resolveEntry(entryToReview.client_id, entryToReview.context);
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
    if (next) requestAnimationFrame(() => document.getElementById('levels')?.scrollIntoView({block:'nearest'}));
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
  const [estimate, setEstimate] = useState<EntryEstimate | null>(null);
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
          if (res.symbol === targetSym) setTicker(old => old?.symbol === targetSym && old.time > res.time ? old : res);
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

  const livePrice = engineOnline && snapshot?.fresh ? tickerPrice : null;
  const plan = estimate?.symbol === symbol && activeTab === 'entry' && livePrice ? estimate : null;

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
    if (activeTab === 'entry') {
      if (plan) {
        for (const level of plan.levels) {
          lines.push({ price:level.price, title:`Plan: ${level.tag}`, role:'cool', dashed:true });
        }
        if (plan.auto_protect) {
          lines.push({price:plan.trigger_price, title:'Gatillo previsto', role:'accent', dashed:true});
          if (plan.clean_tp) lines.push({price:plan.clean_tp.price, title:'TP previsto', role:'ok', dashed:true});
        }
      }
      return lines;
    }
    return preview?.symbol === symbol ? [...lines, ...preview.lines] : lines;
  }, [currentPosition, preview, symbol, engineOnline, snapshot?.fresh, activeTab, plan]);

  const applySymbol = (raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean) return;
    const normalized = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    if (symbol === normalized) {
      setSymbolInput(symbol);
      return;
    }
    setSymbol(normalized);
    setActiveTab('entry');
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
    document.getElementById('ticket')?.scrollIntoView({block:'nearest'});
  };

  const verified = engineOnline && snapshot?.fresh && snapshot.as_of && Math.abs(clock - snapshot.as_of) < 12000;
  const acc = verified ? snapshot.account : null;
  const usedPct = acc && acc.marginBalance > 0 ? acc.initialMargin / acc.marginBalance * 100 : null;
  const uPnl = acc?.unrealizedProfit ?? 0;

  return (
    <div className="terminal-layout space-y-3">
      <SafetyCenter target={target} onTarget={setTarget} clock={clock} />
      {snapshot?.working_entries?.map(entry => (
        <div key={entry.client_id} className="console-panel p-3 text-xs">
          {entry.symbol}: {entry.status === 'NEW' ? 'Entrada aceptada' : 'Ejecución parcial'}. Ejecutado {entry.executed} de {entry.quantity}.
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
            <button type="button" disabled={!engineOnline} className="btn-quiet"
              onClick={() => setEntryToReview({...entry, context:snapshot.safety.context})}>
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
      <dl className="console-panels terminal-metrics" aria-label="Cuenta de futuros en USDT">
        <div><dt>Patrimonio / USDT</dt><dd className="reading-lg">{amount(acc?.marginBalance, 2)}</dd>
          <span>Billetera <b className="measured">{amount(acc?.walletBalance, 2)}</b></span></div>
        <div><dt>Margen disponible</dt><dd className="reading-lg">{amount(acc?.availableBalance, 2)}</dd>
          <span>Uso de margen <b className="measured">{amount(usedPct, 1)} %</b></span></div>
        <div><dt>PnL no realizado</dt>
          <dd className={`reading-lg ${uPnl > 0 ? 'text-ok' : uPnl < 0 ? 'text-bad' : ''}`}>
            {acc && uPnl > 0 ? '+' : ''}{amount(acc?.unrealizedProfit, 4)}
          </dd>
          <span>Posiciones <b className="measured">{verified ? snapshot.active_counts.positions : '—'}</b></span></div>
        <div><dt>Exposición bruta</dt><dd className="reading-lg">{amount(verified ? snapshot.safety.exposure?.gross : null, 2)}</dd>
          <span>Neta <b className="measured">{amount(verified ? snapshot.safety.exposure?.net : null, 2)}</b></span></div>
      </dl>
      <section className="console-panel" aria-label="Mercado seleccionado">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
          <form onSubmit={e => { e.preventDefault(); applySymbol(symbolInput); }} className="flex items-center gap-1.5">
            <div className="relative">
              <Search size={14} aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-muted"/>
              <input aria-label="Buscar símbolo" value={symbolInput} onChange={e => setSymbolInput(e.target.value.toUpperCase())}
                className="console-input measured pl-7 pr-1 w-32" placeholder="BTCUSDT"/>
            </div>
            <button type="submit" className="btn-quiet">Abrir par</button>
          </form>
          <div className="order-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:order-none">
            <span className={livePrice ? 'text-ink' : 'text-accent'}>
              Último: <span className="measured text-base">{ticker?.symbol === symbol ? ticker.price : '—'}</span>
              {' '}({age === null ? 'sin datos' : `${age} s`}){!livePrice && ' / Entrada bloqueada'}
            </span>
            {currentPosition?.markPrice != null && <span className="text-muted">Mark: <span className="measured text-ink">
              {currentPosition.markPrice}</span> {engineOnline && snapshot?.fresh && snapshot.as_of && clock ?
              `(${Math.max(0, Math.floor((clock - snapshot.as_of) / 1000))} s)` : 'sin verificar'}</span>}
            {!showChart && engineOnline && <button className="p-1.5 cursor-pointer text-muted hover:text-ink"
              aria-label="Actualizar precio actual" disabled={refreshingTicker} onClick={() => void fetchLightweightPrice(symbol)}>
              <RefreshCw size={13} className={refreshingTicker ? 'animate-spin' : ''}/>
            </button>}
          </div>
          <button type="button" onClick={toggleChart} aria-pressed={showChart}
            aria-label={showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'} className="btn-quiet ml-auto">
            <CandlestickChart size={15} aria-hidden="true"/>
            <span className="hidden sm:inline">{showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'}</span>
          </button>
        </div>
        <div className="flex overflow-x-auto gap-1 border-t border-rule px-2 py-1" aria-label="Acceso rápido a símbolos">
          {tickerSymbols.map(s => {
            const pnl = verified ? openPositionsMap.get(s) : null;
            return <button type="button" key={s} aria-pressed={s === symbol} onClick={() => applySymbol(s)}
              className="px-2.5 min-h-8 rounded-chip text-xs border border-transparent flex items-center gap-1.5 cursor-pointer text-muted hover:text-ink hover:border-rule-2 aria-pressed:bg-cool-soft aria-pressed:text-cool">
              <span className="measured">{s.replace(/USDT$/, '')}</span>
              {pnl != null && <span className={`measured ${pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : ''}`}>{amount(pnl, 2)}</span>}
            </button>;
          })}
        </div>
      </section>
      <nav className="terminal-jumps" aria-label="Ir a sección">
        <a href="#ticket">Boleta</a>
        <a href="#levels">{showChart ? 'Gráfico' : 'Niveles'}</a>
        <a href="#positions">Posiciones ({verified ? snapshot.active_counts.positions : '—'})</a>
      </nav>
      <div className="terminal-grid">
        <div className="space-y-3 min-w-0" id="levels">
          {showChart && (
            <PriceLadderChart
              key={symbol}
              symbol={symbol}
              priceLines={chartLines}
              onLastPrice={(sym, price, time) => { if (sym === symbol) setTicker({ symbol: sym, price, time }); }}
              onSelectPrice={setPickedChartPrice}
            />
          )}
          {activeTab === 'entry' && <EntrySummary plan={verified ? plan : null} snapshot={verified ? snapshot : null}/>}
          {!showChart && chartLines.length > 0 && (!plan || currentPosition) && (
            <div className="console-panel p-3 flex flex-wrap items-center gap-1.5 text-xs">
              {chartLines.map(l => <span key={l.title} className={`chip ${ROLE_CHIP[l.role]}`}>
                {l.title} <span className="measured">{amount(l.price,12)}</span>
                {livePrice && <span className="measured">({amount((l.price / livePrice - 1) * 100,2)} %)</span>}
              </span>)}
            </div>
          )}
          <div id="positions">
            <LivePositionsPanel
              key={snapshot?.safety.context}
              onCloseTarget={setTarget}
              selectedSymbol={symbol}
              onSelectSymbol={applySymbol}
              onAction={handlePositionAction}
            />
            {snapshot && <p className="px-1 pt-2 text-xs text-muted">
              Protecciones {snapshot.active_counts.protections} / Desmontes {snapshot.active_counts.hedges} / Auto-TP {snapshot.active_counts.tp_monitors}
            </p>}
          </div>
        </div>
        <div className="min-w-0" id="ticket">
          <ActionWorkspace
            key={`${symbol}:${snapshot?.safety.context}:${snapshot?.safety.account}:${snapshot?.dry_run}`}
            symbol={symbol}
            livePrice={livePrice}
            priceTime={ticker?.symbol === symbol ? ticker.time : null}
            pickedChartPrice={pickedChartPrice}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            position={currentPosition}
            onPreviewLinesChange={updatePreviewLines}
            onEstimate={setEstimate}
            clock={clock}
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
