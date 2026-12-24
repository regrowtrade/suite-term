'use client';

import { Suspense, useMemo, useState, useEffect, useCallback, useSyncExternalStore } from 'react';
import { useSearchParams } from 'next/navigation';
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
import { MarketWorkspace } from '@/components/terminal/MarketWorkspace';
import { OrderCenter } from '@/components/terminal/OrderCenter';
import { ShortcutHelp } from '@/components/terminal/ShortcutHelp';
import { SessionPanel } from '@/components/terminal/SessionPanel';
import { SimulationPanel } from '@/components/terminal/SimulationPanel';
import { JournalPanel } from '@/components/terminal/JournalPanel';
import { shortcutBlocked } from '@/components/terminal/shortcuts';
import { orderBookIsVerified, useSymbolOrders } from '@/app/hooks/useSymbolOrders';
import './terminal.css';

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
  muted: '',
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
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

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

  const toggleChart = useCallback(() => {
    const next = !getChartPrefSnapshot();
    try {
      window.localStorage.setItem(CHART_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    chartListeners.forEach((fn) => fn());
    if (next) requestAnimationFrame(() => document.getElementById('levels')?.scrollIntoView({ block: 'nearest' }));
  }, []);

  const paramSym = searchParams.get('symbol');
  const normalizedParam = paramSym
    ? paramSym.toUpperCase().endsWith('USDT')
      ? paramSym.toUpperCase()
      : `${paramSym.toUpperCase()}USDT`
    : null;

  const [symbol, setSymbol] = useState(normalizedParam || 'BTCUSDT');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('entry');
  if (snapshot?.dry_run && activeTab !== 'entry') setActiveTab('entry');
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
        setPickedChartPrice(null);
        setPreview(null);
      });
    }
  }, [normalizedParam]);

  const currentPosition = useMemo(
    () => snapshot?.positions.find((p) => p.symbol === symbol) || null,
    [snapshot, symbol]
  );

  const verified = !!(
    engineOnline && snapshot?.fresh && snapshot.as_of
    && clock > 0 && Math.abs(clock - snapshot.as_of) < 12000
  );

  const ordersEnabled = engineOnline && !!snapshot && !snapshot.dry_run;
  const symbolOrders = useSymbolOrders(symbol, ordersEnabled);
  const symbolOrderBook = symbolOrders.data?.symbol === symbol ? symbolOrders.data : null;
  const ordersVerified = orderBookIsVerified(
    symbolOrderBook, symbolOrders.error, engineOnline, clock, symbol,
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

  const chartLines = useMemo(() => {
    const lines: ChartPriceLineSpec[] = [];
    const sourceLabel = snapshot?.dry_run ? 'Simulación' : 'Binance';
    if (currentPosition?.long) {
      lines.push({
        price: currentPosition.long.entryPrice,
        title: `${verified ? `${sourceLabel} · ` : 'Sin verificar · '}Posición LONG (${currentPosition.long.amount})`,
        role: 'ok',
        basis: verified ? 'confirmed' : 'unverified',
        lineWidth: 2,
      });
    }
    if (currentPosition?.short) {
      lines.push({
        price: currentPosition.short.entryPrice,
        title: `${verified ? `${sourceLabel} · ` : 'Sin verificar · '}Posición SHORT (${currentPosition.short.amount})`,
        role: 'bad',
        basis: verified ? 'confirmed' : 'unverified',
        lineWidth: 2,
      });
    }

    const actualOrders = ordersVerified && symbolOrderBook
      ? [...symbolOrderBook.open_orders, ...symbolOrderBook.open_algos]
      : [];

    if (currentPosition?.protection) {
      const exits = currentPosition.protection.exit_strategy;
      if (!ordersVerified) {
        const confirmed = verified && currentPosition.protection.confirmed;
        lines.push({
          price: currentPosition.protection.trigger_price,
          title: `${confirmed ? `${sourceLabel} · ` : 'Sin verificar · '}Cobertura`,
          basis: confirmed ? 'confirmed' : 'unverified',
          role: 'accent',
          lineWidth: 2,
        });
      }
      if (exits?.target && exits.target !== currentPosition.protection.trigger_price) {
        lines.push({
          price: exits.target,
          title: 'Plan · Cobertura propuesta',
          role: 'cool',
          basis: 'planned',
        });
      }
      if (exits?.break_even && exits.remaining) {
        lines.push({ price: exits.break_even, title: 'Plan · BE estimado', role: 'ok', basis: 'planned' });
      }
      if (currentPosition.protection.avg_price) {
        lines.push({
          price: currentPosition.protection.avg_price,
          title: 'Plan · Promedio',
          role: 'cool',
          basis: 'planned',
        });
      }
    }
    if (currentPosition?.hedge?.sl_price && !ordersVerified) {
      const confirmed = verified && currentPosition.hedge.sl_confirmed;
      lines.push({
        price: currentPosition.hedge.sl_price,
        title: `${confirmed ? `${sourceLabel} · ` : 'Sin verificar · '}SL desmonte`,
        basis: confirmed ? 'confirmed' : 'unverified',
        role: 'bad',
        lineWidth: 2,
      });
    }
    if (currentPosition?.tp?.entry_price) {
      const offset =
        currentPosition.tp.side === 'LONG'
          ? 1 + currentPosition.tp.take_profit / 100
          : 1 - currentPosition.tp.take_profit / 100;
      const tpLabel = currentPosition.tp.mode === 'clean'
        ? 'TP 1:1.5'
        : `TP ${currentPosition.tp.take_profit.toFixed(1)}%`;
      const hasTpOrder = actualOrders.some((order) => order.role === 'tp');
      if (!ordersVerified) {
        const confirmed = verified && currentPosition.tp.confirmed;
        lines.push({
          price: currentPosition.tp.entry_price * offset,
          title: `${confirmed ? `${sourceLabel} · ` : 'Sin verificar · '}${tpLabel}`,
          role: 'ok',
          basis: confirmed ? 'confirmed' : 'unverified',
        });
      } else if (!hasTpOrder) {
        lines.push({
          price: currentPosition.tp.entry_price * offset,
          title: `Plan · ${tpLabel}`,
          role: 'ok',
          basis: 'planned',
        });
      }
    }

    for (const order of actualOrders) {
      const rawPrice = order.trigger_price && Number(order.trigger_price) > 0
        ? order.trigger_price
        : order.price && Number(order.price) > 0 ? order.price : null;
      const price = rawPrice === null ? null : Number(rawPrice);
      if (price === null || !Number.isFinite(price) || price <= 0) continue;
      const own = order.owner === 'own';
      const role: PriceLineRole = order.role === 'coverage' ? 'accent'
        : order.role === 'hedge_sl' ? 'bad'
        : order.role === 'tp' || order.role === 'hedge_tp' ? 'ok'
        : order.role === 'external' ? 'muted'
        : order.role === 'unknown' ? 'accent'
        : 'cool';
      const label = own ? order.role_label : `Externa ${order.type ?? ''}`.trim();
      lines.push({
        price,
        title: `Binance · ${label}${order.side ? ` ${order.side}` : ''}`,
        role,
        basis: 'confirmed',
        lineWidth: order.role === 'coverage' || order.role === 'hedge_sl' ? 2 : 1,
      });
    }

    if (activeTab === 'entry') {
      if (plan) {
        for (const level of plan.levels) {
          lines.push({
            price: level.price,
            title: `Plan · ${level.tag}`,
            role: 'cool',
            basis: 'planned',
            dashed: true,
          });
        }
        if (plan.auto_protect) {
          lines.push({
            price: plan.trigger_price,
            title: 'Plan · Gatillo previsto',
            role: 'accent',
            basis: 'planned',
            dashed: true,
            lineWidth: 2,
          });
          if (plan.clean_tp) {
            lines.push({
              price: plan.clean_tp.price,
              title: 'Plan · TP previsto',
              role: 'ok',
              basis: 'planned',
              dashed: true,
            });
          }
        }
      }
      return lines;
    }
    return preview?.symbol === symbol ? [...lines, ...preview.lines] : lines;
  }, [currentPosition, preview, symbol, activeTab, plan, verified, ordersVerified, symbolOrderBook, snapshot?.dry_run]);

  const applySymbol = (raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean) return;
    const normalized = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    if (normalized === symbol) return;
    setSymbol(normalized);
    setActiveTab('entry');
    setTicker(null);
    setPickedChartPrice(null);
    setPreview(null);
  };

  const handlePositionAction = (sym: string, tab: WorkspaceTab) => {
    setSymbol(sym);
    setActiveTab(tab);
    if (sym !== symbol) setPickedChartPrice(null);
    setPreview(null);
    document.getElementById('ticket')?.scrollIntoView({ block: 'nearest' });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shortcutBlocked(event)) return;
      const key = event.key.toLowerCase();
      if (key === 'g') {
        event.preventDefault();
        toggleChart();
      } else if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleChart]);

  const acc = verified ? snapshot.account : null;
  const usedPct = acc && acc.marginBalance > 0 ? acc.initialMargin / acc.marginBalance * 100 : null;
  const uPnl = acc?.unrealizedProfit ?? 0;
  const openOrderCount = ordersVerified && symbolOrderBook
    ? symbolOrderBook.open_orders.length + symbolOrderBook.open_algos.length
    : null;

  return (
    <div className="terminal-layout space-y-3">
      <SafetyCenter target={target} onTarget={setTarget} clock={clock} />
      <SessionPanel />
      {shortcutsOpen && <ShortcutHelp onClose={() => setShortcutsOpen(false)} />}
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
              onClick={() => setEntryToReview({ ...entry, context: snapshot.safety.context })}>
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
      <MarketWorkspace
        symbol={symbol}
        engineOnline={engineOnline}
        snapshot={snapshot}
        clock={clock}
        ticker={ticker}
        livePrice={livePrice}
        refreshingTicker={refreshingTicker}
        onRefreshTicker={() => void fetchLightweightPrice(symbol)}
        onApplySymbol={applySymbol}
        showChart={showChart}
        onToggleChart={toggleChart}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />
      <nav className="terminal-jumps" aria-label="Ir a sección">
        <a href="#ticket">Boleta</a>
        <a href="#levels">{showChart ? 'Gráfico' : 'Niveles'}</a>
        <a href="#orders">Órdenes{openOrderCount !== null ? ` (${openOrderCount})` : ''}</a>
        <a href="#positions">Posiciones ({verified ? snapshot.active_counts.positions : '—'})</a>
        {snapshot?.dry_run && snapshot.simulation && <a href="#simulation">Simulador</a>}
        {snapshot?.journal !== undefined && <a href="#journal">Diario</a>}
      </nav>
      <div className="terminal-grid">
        <div className="space-y-3 min-w-0" id="levels">
          {showChart && (
            <PriceLadderChart
              key={symbol}
              symbol={symbol}
              priceLines={chartLines}
              confirmedLabel={snapshot?.dry_run ? 'la cartera simulada' : 'Binance'}
              onLastPrice={(sym, price, time) => { if (sym === symbol) setTicker({ symbol: sym, price, time }); }}
              onSelectPrice={setPickedChartPrice}
            />
          )}
          {activeTab === 'entry' && <EntrySummary plan={verified ? plan : null} snapshot={verified ? snapshot : null} />}
          {snapshot?.dry_run && snapshot.simulation && (
            <div id="simulation"><SimulationPanel /></div>
          )}
          {!showChart && chartLines.length > 0 && (!plan || currentPosition) && (
            <div className="console-panel p-3 flex flex-wrap items-center gap-1.5 text-xs">
              <span className="w-full text-[11px] text-muted">
                Niveles previstos y confirmados. En {snapshot?.dry_run ? 'la cartera simulada' : 'Binance'} se muestran con línea continua; el plan, con línea discontinua.
              </span>
              {chartLines.map((l, idx) => (
                <span
                  key={`${l.basis}-${l.title}-${idx}`}
                  data-basis={l.basis}
                  className={`chip ${ROLE_CHIP[l.role]} ${l.basis === 'confirmed' ? '' : 'border-dashed'}`}
                >
                  {l.title} <span className="measured">{amount(l.price, 12)}</span>
                  {livePrice && <span className="measured">({amount((l.price / livePrice - 1) * 100, 2)} %)</span>}
                </span>
              ))}
            </div>
          )}
          <div id="orders">
            <OrderCenter
              symbol={symbol}
              clock={clock}
              engineOnline={engineOnline}
              orders={symbolOrderBook}
              ordersError={symbolOrders.error}
              ordersLoading={symbolOrders.loading}
              onRefreshOrders={symbolOrders.refresh}
              onReviewEntryCancellation={() => setTarget({ scope: 'CANCEL' })}
            />
          </div>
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
          {snapshot?.journal !== undefined && (
            <div id="journal"><JournalPanel /></div>
          )}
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
