'use client';

import {
  Suspense,
  useMemo,
  useState,
  useEffect,
  useCallback,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useSearchParams } from 'next/navigation';
import {
  CandlestickChart,
  ChevronDown,
  ChevronUp,
  Keyboard,
  LayoutGrid,
  List,
  MoreHorizontal,
  PanelLeft,
  RotateCcw,
  SlidersHorizontal,
  TrendingUp,
} from 'lucide-react';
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
import { SafetyAlertsBanner, SafetyCenter, useSafetyAlerts } from '@/components/terminal/SafetyCenter';
import type { EntryEstimate, SafetyTarget } from '@/app/lib/engineClient';
import { amount, EntrySummary } from '@/components/terminal/EntrySummary';
import { MarketWorkspace } from '@/components/terminal/MarketWorkspace';
import { useMarketQuotes, quoteIsFresh } from '@/app/hooks/useMarketQuotes';
import { OrderCenter } from '@/components/terminal/OrderCenter';
import { ShortcutHelp } from '@/components/terminal/ShortcutHelp';
import { SessionAlertsBanner, SessionPanel } from '@/components/terminal/SessionPanel';
import { SimulationPanel } from '@/components/terminal/SimulationPanel';
import { JournalPanel } from '@/components/terminal/JournalPanel';
import { EngineActivityPanel } from '@/components/terminal/EngineActivityPanel';
import { shortcutBlocked } from '@/components/terminal/shortcuts';
import { orderBookIsVerified, useSymbolOrders } from '@/app/hooks/useSymbolOrders';
import './terminal.css';

const CHART_STORAGE_KEY = 'regrow.terminal.showChart';
const LAYOUT_STORAGE_KEY = 'regrow.terminal.layout.v2';
const chartListeners = new Set<() => void>();

function subscribeChartPref(listener: () => void) {
  chartListeners.add(listener);
  return () => {
    chartListeners.delete(listener);
  };
}

// Visible por defecto en la primera visita; respeta preferencia explícita ('0' = oculto).
function getChartPrefSnapshot() {
  try {
    return window.localStorage.getItem(CHART_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

type WorkspacePreset = 'standard' | 'watchlist' | 'manage';
type DockTab =
  | 'positions'
  | 'open'
  | 'conditional'
  | 'plan'
  | 'history'
  | 'journal'
  | 'session'
  | 'activity'
  | 'simulation';
type MobileTab = 'market' | 'chart' | 'trade' | 'positions' | 'more';

interface LayoutPrefs {
  leftWidth: number;
  rightWidth: number;
  dockHeight: number;
  workspace: WorkspacePreset;
  dockCollapsed: boolean;
}

const DEFAULT_LAYOUT: LayoutPrefs = {
  leftWidth: 248,
  rightWidth: 356,
  dockHeight: 235,
  workspace: 'standard',
  dockCollapsed: false,
};

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function readLayout(): LayoutPrefs {
  if (typeof window === 'undefined') return DEFAULT_LAYOUT;
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return DEFAULT_LAYOUT;
    const parsed = JSON.parse(raw);
    return {
      leftWidth: typeof parsed.leftWidth === 'number' ? clamp(parsed.leftWidth, 216, 360) : DEFAULT_LAYOUT.leftWidth,
      rightWidth: typeof parsed.rightWidth === 'number' ? clamp(parsed.rightWidth, 320, 440) : DEFAULT_LAYOUT.rightWidth,
      dockHeight: typeof parsed.dockHeight === 'number' ? clamp(parsed.dockHeight, 150, 500) : DEFAULT_LAYOUT.dockHeight,
      workspace: parsed.workspace === 'watchlist' || parsed.workspace === 'manage' ? parsed.workspace : 'standard',
      dockCollapsed: typeof parsed.dockCollapsed === 'boolean' ? parsed.dockCollapsed : false,
    };
  } catch {
    return DEFAULT_LAYOUT;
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
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [symbolPickerOpen, setSymbolPickerOpen] = useState(false);
  const symbolPickerRef = useRef<HTMLDivElement>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [layout, setLayout] = useState<LayoutPrefs>(() => readLayout());
  const [dockTab, setDockTab] = useState<DockTab>('positions');
  const [mobileTab, setMobileTab] = useState<MobileTab>('chart');
  const [customSymbols, setCustomSymbols] = useState<string[]>([]);

  const updateLayout = useCallback((patch: Partial<LayoutPrefs> | ((prev: LayoutPrefs) => LayoutPrefs)) => {
    setLayout((prev) => {
      const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
      try {
        window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const resetLayout = useCallback(() => {
    updateLayout(DEFAULT_LAYOUT);
  }, [updateLayout]);

  const setWorkspace = useCallback((workspace: WorkspacePreset) => {
    updateLayout((prev) => ({
      ...prev,
      workspace,
      dockCollapsed: false,
      dockHeight: workspace === 'manage' ? 370 : 235,
    }));
  }, [updateLayout]);

  useEffect(() => {
    if (!symbolPickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (symbolPickerRef.current && !symbolPickerRef.current.contains(e.target as Node)) {
        setSymbolPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSymbolPickerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [symbolPickerOpen]);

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
    () => true
  );

  const toggleChart = useCallback(() => {
    const next = !getChartPrefSnapshot();
    try {
      window.localStorage.setItem(CHART_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    chartListeners.forEach((fn) => fn());
  }, []);

  const paramSym = searchParams.get('symbol');
  const normalizedParam = paramSym
    ? paramSym.toUpperCase().endsWith('USDT')
      ? paramSym.toUpperCase()
      : `${paramSym.toUpperCase()}USDT`
    : null;

  const [symbol, setSymbol] = useState(normalizedParam || 'BTCUSDT');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('entry');
  if (snapshot?.dry_run && activeTab !== 'entry' && activeTab !== 'hedge') setActiveTab('entry');
  const [chartTicker, setTicker] = useState<{ symbol: string; price: number; time: number } | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const openPositionSymbols = useMemo(
    () => (snapshot?.positions ?? []).filter(p => p.long || p.short).map(p => p.symbol),
    [snapshot?.positions]
  );
  const quotesState = useMarketQuotes(symbol, openPositionSymbols, engineOnline, customSymbols);
  const quote = quotesState.quotes[symbol];
  const ticker = showChart && chartTicker?.symbol === symbol && (!quote || chartTicker.time > quote.time)
    ? chartTicker : quote ?? null;
  const tickerPrice = ticker && !quotesState.error && quoteIsFresh(ticker, clock) ? ticker.price : null;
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

  // Suspender lectura de órdenes del símbolo cuando ni el gráfico ni las pestañas de órdenes están visibles (nunca suspende seguridad).
  const ordersVisible = showChart || dockTab === 'open' || dockTab === 'conditional' || dockTab === 'history';
  const ordersEnabled = engineOnline && !!snapshot && !snapshot.dry_run && ordersVisible;
  const symbolOrders = useSymbolOrders(symbol, ordersEnabled ? snapshot.safety.context : undefined);
  const symbolOrderBook = symbolOrders.data?.symbol === symbol ? symbolOrders.data : null;
  const ordersVerified = orderBookIsVerified(
    symbolOrderBook, symbolOrders.error, engineOnline, clock, symbol,
  );

  const livePrice = verified ? tickerPrice : null;
  const plan = estimate?.symbol === symbol && activeTab === 'entry' && livePrice ? estimate : null;

  const handleLastPrice = useCallback((sym: string, price: number, time: number) => {
    setTicker((old) => (old?.symbol === sym && old.time > time ? old : { symbol: sym, price, time }));
  }, []);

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
      if (currentPosition.long.liquidationPrice && currentPosition.long.liquidationPrice > 0) {
        lines.push({
          price: currentPosition.long.liquidationPrice,
          title: `${verified ? `${sourceLabel} · ` : 'Sin verificar · '}Liq. LONG`,
          role: 'bad',
          basis: verified ? 'confirmed' : 'unverified',
          dashed: true,
        });
      }
    }
    if (currentPosition?.short) {
      lines.push({
        price: currentPosition.short.entryPrice,
        title: `${verified ? `${sourceLabel} · ` : 'Sin verificar · '}Posición SHORT (${currentPosition.short.amount})`,
        role: 'bad',
        basis: verified ? 'confirmed' : 'unverified',
        lineWidth: 2,
      });
      if (currentPosition.short.liquidationPrice && currentPosition.short.liquidationPrice > 0) {
        lines.push({
          price: currentPosition.short.liquidationPrice,
          title: `${verified ? `${sourceLabel} · ` : 'Sin verificar · '}Liq. SHORT`,
          role: 'bad',
          basis: verified ? 'confirmed' : 'unverified',
          dashed: true,
        });
      }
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

  const applySymbol = useCallback((raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean) return;
    const normalized = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    setSymbolPickerOpen(false);
    if (normalized === symbol) return;
    setSymbol(normalized);
    setActiveTab('entry');
    setTicker(null);
    setPickedChartPrice(null);
    setPreview(null);
  }, [symbol]);

  const handlePositionAction = (sym: string, tab: WorkspaceTab) => {
    setSymbol(sym);
    setActiveTab(tab);
    if (sym !== symbol) setPickedChartPrice(null);
    setPreview(null);
    setMobileTab('trade');
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shortcutBlocked(event)) return;
      const key = event.key.toLowerCase();
      if (key === 'g') {
        event.preventDefault();
        toggleChart();
      } else if (key === 'f') {
        event.preventDefault();
        setWorkspace(layout.workspace === 'watchlist' ? 'standard' : 'watchlist');
      } else if (event.key === '/' && layout.workspace !== 'watchlist') {
        event.preventDefault();
        setSymbolPickerOpen(true);
      } else if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleChart, setWorkspace, layout.workspace]);

  // Drag & keyboard handlers for splitters
  const startDrag = (axis: 'left' | 'right' | 'dock') => (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startLayout = layout;
    const onMove = (e: PointerEvent) => {
      if (axis === 'left') {
        updateLayout({ leftWidth: clamp(startLayout.leftWidth + (e.clientX - startX), 216, 360) });
      } else if (axis === 'right') {
        updateLayout({ rightWidth: clamp(startLayout.rightWidth - (e.clientX - startX), 320, 440) });
      } else {
        updateLayout({ dockCollapsed: false, dockHeight: clamp(startLayout.dockHeight - (e.clientY - startY), 150, 500) });
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onSplitterKey = (axis: 'left' | 'right' | 'dock') => (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 16;
    if (e.key === 'Home') {
      e.preventDefault();
      resetLayout();
      return;
    }
    if (axis === 'left' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      updateLayout((p) => ({ ...p, leftWidth: clamp(p.leftWidth + (e.key === 'ArrowRight' ? step : -step), 216, 360) }));
    } else if (axis === 'right' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      updateLayout((p) => ({ ...p, rightWidth: clamp(p.rightWidth + (e.key === 'ArrowLeft' ? step : -step), 320, 440) }));
    } else if (axis === 'dock' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      updateLayout((p) => ({ ...p, dockCollapsed: false, dockHeight: clamp(p.dockHeight + (e.key === 'ArrowUp' ? step : -step), 150, 500) }));
    }
  };

  const safetyAlerts = useSafetyAlerts(clock);
  const acc = verified ? snapshot.account : null;
  const usedPct = acc && acc.marginBalance > 0 ? (acc.initialMargin / acc.marginBalance) * 100 : null;
  const uPnl = acc?.unrealizedProfit ?? 0;
  const openOrdersCount = ordersVerified && symbolOrderBook ? symbolOrderBook.open_orders.length : null;
  const condOrdersCount = ordersVerified && symbolOrderBook ? symbolOrderBook.open_algos.length : null;
  const positionsCount = verified ? snapshot.active_counts.positions : null;
  const age = ticker?.symbol === symbol && clock && ticker.time <= clock + 1500
    ? Math.max(0, Math.floor((clock - ticker.time) / 1000))
    : null;
  const sessionHasAlert = !!(
    snapshot?.session && (
      snapshot.session.status === 'corrupt'
      || !engineOnline
      || !snapshot.fresh
      || (snapshot.session.status === 'active' && snapshot.session.blocked.length > 0)
    )
  );
  const showAlertsBand = !!(
    safetyAlerts.hasAlerts
    || sessionHasAlert
    || snapshot?.working_entries?.length
    || snapshot?.pending_entries?.length
    || reviewError
  );

  const activeDockTab: DockTab = !snapshot?.dry_run && dockTab === 'simulation' ? 'positions' : dockTab;

  const cockpitStyle = {
    '--left-col': `${layout.leftWidth}px`,
    '--right-col': `${layout.rightWidth}px`,
    '--dock-h': `${layout.dockHeight}px`,
  } as CSSProperties;

  const dockTabs: { id: DockTab; label: string; badge?: string | number | null }[] = [
    { id: 'positions', label: 'Posiciones', badge: positionsCount },
    { id: 'open', label: 'Abiertas', badge: openOrdersCount },
    { id: 'conditional', label: 'Condicionales', badge: condOrdersCount },
    { id: 'plan', label: 'Plan' },
    { id: 'history', label: 'Historial' },
    { id: 'journal', label: 'Diario', badge: snapshot?.journal?.length ?? null },
    { id: 'session', label: 'Sesión' },
    { id: 'activity', label: 'Actividad' },
    ...(snapshot?.dry_run && snapshot.simulation ? [{ id: 'simulation' as const, label: 'Simulador' }] : []),
  ];

  const showWatchlistColumn = layout.workspace === 'watchlist' || mobileTab === 'market';

  return (
    <div className="terminal-layout" data-mobile-tab={mobileTab} style={cockpitStyle}>
      {/* BARRA UNIFICADA DE INSTRUMENTO, CUENTA Y SEGURIDAD (46px, estilo Binance / Finandy) */}
      <div className="terminal-ticker-bar" aria-label="Mercado seleccionado y resumen financiero">
        <div className="ticker-instrument-group" ref={symbolPickerRef}>
          {/* Selector desplegable de par estilo Binance (BTCUSDT Perp ▾) */}
          <button
            type="button"
            onClick={() => setSymbolPickerOpen((v) => !v)}
            aria-expanded={symbolPickerOpen}
            aria-label="Cambiar par de futuros"
            className="symbol-trigger-btn"
          >
            <h1 className="measured text-sm font-medium text-ink leading-none">{symbol}</h1>
            <span className="text-[10px] px-1 py-0.5 rounded-chip bg-paper-2 border border-rule text-muted leading-none">
              Perp
            </span>
            <ChevronDown size={13} className={`text-muted transition-transform ${symbolPickerOpen ? 'rotate-180 text-cool' : ''}`} aria-hidden="true" />
          </button>

          {symbolPickerOpen && (
            <div className="symbol-picker-popover" role="dialog" aria-label="Selector rápido de mercados">
              <MarketWorkspace
                symbol={symbol}
                engineOnline={engineOnline}
                snapshot={snapshot}
                clock={clock}
                quotesState={quotesState}
                onApplySymbol={applySymbol}
                onCustomSymbolsChange={setCustomSymbols}
              />
            </div>
          )}

          {/* Precio principal + frescura */}
          <div className="ticker-price-stack" aria-label="Mercado seleccionado">
            <span className={`measured text-base font-medium leading-none ${livePrice ? 'text-ok' : 'text-accent'}`}>
              {ticker?.symbol === symbol ? ticker.price : '—'}
            </span>
            <span className="text-[10px] text-muted measured whitespace-nowrap">
              {age === null ? 'sin datos' : `${age}s`}{!livePrice && ' · bloqueado'}
            </span>
          </div>

          {/* Métricas financieras inline con divisores (sin duplicar TelemetryHeader) */}
          <dl className="ticker-stats-strip hidden md:flex" aria-label="Cuenta de futuros en USDT">
            {verified && currentPosition?.markPrice != null && (
              <div className="ticker-stat">
                <dt>{snapshot.dry_run ? 'Ref.' : 'Mark'}</dt>
                <dd>{currentPosition.markPrice}</dd>
              </div>
            )}
            <div className="ticker-stat">
              <dt>Patrimonio</dt>
              <dd>{amount(acc?.marginBalance, 2)} <span className="text-[10px] text-muted font-normal">USDT</span></dd>
            </div>
            <div className="ticker-stat">
              <dt>Disponible</dt>
              <dd>{amount(acc?.availableBalance, 2)}{usedPct != null ? <span className="text-[10px] text-muted font-normal"> ({amount(usedPct, 0)}%)</span> : null}</dd>
            </div>
            <div className="ticker-stat">
              <dt>PnL flotante</dt>
              <dd className={uPnl > 0 ? 'text-ok' : uPnl < 0 ? 'text-bad' : ''}>
                {acc && uPnl > 0 ? '+' : ''}{amount(acc?.unrealizedProfit, 2)}
              </dd>
            </div>
            <div className="ticker-stat hidden xl:flex">
              <dt>Riesgo abierto</dt>
              <dd>{amount(verified ? snapshot.safety.exposure?.open : null, 2)} <span className="text-[10px] text-muted font-normal">USDT</span></dd>
            </div>
            <div className="ticker-stat hidden 2xl:flex">
              <dt>Exposición B / N</dt>
              <dd>{amount(verified ? snapshot.safety.exposure?.gross : null, 2)} / {amount(verified ? snapshot.safety.exposure?.net : null, 2)}</dd>
            </div>
          </dl>
        </div>

        {/* Controles rápidos de vista, sesión y seguridad (Emergencia siempre a 1 clic) */}
        <div className="ticker-controls-group">
          <div className="hidden lg:inline-flex items-center gap-0.5 rounded-pill border border-rule bg-paper-3 p-0.5" role="group" aria-label="Modo de espacio de trabajo">
            {(
              [
                ['standard', 'Estándar'],
                ['watchlist', 'Watchlist'],
                ['manage', 'Gestión'],
              ] as [WorkspacePreset, string][]
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={layout.workspace === id}
                onClick={() => setWorkspace(id)}
                className={`px-2 py-0.5 rounded-chip text-[11px] font-medium cursor-pointer transition-colors ${
                  layout.workspace === id ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <SessionPanel pill />

          <SafetyCenter
            target={target}
            onTarget={setTarget}
            clock={clock}
            inline
            externalOpen={safetyOpen}
            onExternalOpenChange={setSafetyOpen}
          />

          <button
            type="button"
            onClick={resetLayout}
            className="desktop-only-control hidden xl:inline-flex p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title="Restablecer tamaños de paneles"
            aria-label="Restablecer layout"
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            aria-label="Atajos de teclado"
            title="Atajos de teclado (?)"
            className="hidden sm:inline-flex p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
          >
            <Keyboard size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {shortcutsOpen && <ShortcutHelp onClose={() => setShortcutsOpen(false)} />}

      {/* BANDA CONDICIONAL DE ALERTAS CRÍTICAS (0px cuando todo está sano; nunca oculta alertas reales) */}
      {showAlertsBand && (
        <div className="terminal-alerts-band">
          <SafetyAlertsBanner clock={clock} onOpen={() => setSafetyOpen(true)} />
          <SessionAlertsBanner />
          {snapshot?.working_entries?.map((entry) => (
            <div key={entry.client_id} className="text-ink-2">
              <strong className="measured text-ink">{entry.symbol}</strong>: {entry.status === 'NEW' ? 'Entrada aceptada' : 'Ejecución parcial'}. Ejecutado {entry.executed} de {entry.quantity}. Para cancelar el saldo pendiente, abre Emergencia.
            </div>
          ))}
          {snapshot?.pending_entries.map((entry) => (
            <div key={entry.client_id} className="flex flex-wrap items-center justify-between gap-2 rounded-chip border border-accent bg-accent-soft px-2.5 py-1">
              <div>
                <span className="text-ink font-medium">
                  {entry.symbol}: {entry.status === 'REVIEW' ? 'revisión manual requerida en Binance' : 'entrada pendiente de confirmación'}
                </span>
                <span className="ml-2 text-muted measured break-all">ID: {entry.client_id}</span>
              </div>
              {entry.status === 'REVIEW' && (
                <button
                  type="button"
                  disabled={!engineOnline}
                  className="btn-quiet min-h-7 px-2 text-xs"
                  onClick={() => setEntryToReview({ ...entry, context: snapshot.safety.context })}
                >
                  Confirmar revisión
                </button>
              )}
            </div>
          ))}
          {reviewError && <p role="alert" className="text-bad">{reviewError}</p>}
        </div>
      )}

      <ConfirmModal
        isOpen={entryToReview !== null}
        title={`Confirmar revisión de ${entryToReview?.symbol ?? ''}`}
        description="Comprueba en Binance la entrada, la posición y las órdenes de protección. Confirma solo cuando hayas resuelto cualquier exposición pendiente. Esto desbloquea nuevas entradas y no envía órdenes."
        variant="warning"
        loading={reviewBusy}
        onClose={() => setEntryToReview(null)}
        onConfirm={confirmEntryReview}
      />

      {/* CABINA DE OPERACIÓN (2 columnas estilo Binance por defecto · 3 columnas estilo Finandy con Watchlist) */}
      <div className="terminal-grid" data-workspace={layout.workspace}>
        {/* COLUMNA OPCIONAL: WATCHLIST ACOPLADO (Finandy 3-col / Pestaña Mercado en móvil) */}
        {showWatchlistColumn && (
          <>
            <aside className="cockpit-col cockpit-watchlist terminal-scroll" aria-label="Panel izquierdo de mercado">
              <MarketWorkspace
                symbol={symbol}
                engineOnline={engineOnline}
                snapshot={snapshot}
                clock={clock}
                quotesState={quotesState}
                onApplySymbol={applySymbol}
                onCustomSymbolsChange={setCustomSymbols}
              />
            </aside>
            {layout.workspace === 'watchlist' && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Redimensionar lista de mercado"
                aria-valuemin={216}
                aria-valuemax={360}
                aria-valuenow={layout.leftWidth}
                tabIndex={0}
                onPointerDown={startDrag('left')}
                onKeyDown={onSplitterKey('left')}
                className="cockpit-splitter cockpit-splitter-v splitter-left"
                title="Arrastra o usa flechas izquierda/derecha (Inicio para restablecer)"
              />
            )}
          </>
        )}

        {/* COLUMNA PRINCIPAL: GRÁFICO + DOCK INFERIOR */}
        <section className="cockpit-col cockpit-center" id="levels" aria-label="Gráfico y panel inferior">
          {/* Área del Gráfico o Alternativa Compacta de Niveles */}
          {showChart ? (
            <div className="chart-slot">
              <PriceLadderChart
                key={symbol}
                symbol={symbol}
                priceLines={chartLines}
                markPrice={verified ? currentPosition?.markPrice ?? null : null}
                confirmedLabel={snapshot?.dry_run ? 'la cartera simulada' : 'Binance'}
                onLastPrice={handleLastPrice}
                onSelectPrice={setPickedChartPrice}
                fillContainer
              />
            </div>
          ) : (
            <div className="levels-fallback border-b border-rule bg-paper-2 px-3 py-2 flex flex-wrap items-center gap-1.5 text-xs shrink-0">
              <span className="w-full text-[11px] text-muted">
                Gráfico oculto (tecla G). Confirmado en {snapshot?.dry_run ? 'la cartera simulada' : 'Binance'}: línea continua · Plan o sin verificar: discontinua.
              </span>
              {chartLines.length > 0 ? chartLines.map((l, idx) => (
                <span
                  key={`${l.basis}-${l.title}-${idx}`}
                  data-basis={l.basis}
                  className={`chip ${ROLE_CHIP[l.role]} ${l.basis === 'confirmed' ? '' : 'border-dashed'}`}
                >
                  {l.title} <span className="measured">{amount(l.price, 12)}</span>
                  {livePrice && <span className="measured">({amount((l.price / livePrice - 1) * 100, 2)} %)</span>}
                </span>
              )) : <span className="text-muted">Sin niveles activos para {symbol}.</span>}
            </div>
          )}

          {/* Divisor Horizontal */}
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Redimensionar panel inferior"
            aria-valuemin={150}
            aria-valuemax={500}
            aria-valuenow={layout.dockHeight}
            tabIndex={0}
            onPointerDown={startDrag('dock')}
            onKeyDown={onSplitterKey('dock')}
            className="cockpit-splitter cockpit-splitter-h"
            title="Arrastra o usa flechas arriba/abajo (Inicio para restablecer)"
          />

          {/* Dock Inferior con Pestañas + Colapso Rápido (estilo Finandy / Binance) */}
          <div className="bottom-dock" data-collapsed={layout.dockCollapsed ? 'true' : 'false'}>
            <div className="dock-tabs-bar">
              <div className="flex items-center gap-0.5" role="tablist" aria-label="Paneles operativos inferiores">
                {dockTabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={activeDockTab === t.id}
                    onClick={() => {
                      setDockTab(t.id);
                      if (layout.dockCollapsed) updateLayout({ dockCollapsed: false });
                    }}
                    className="dock-tab-btn"
                  >
                    <span>{t.label}</span>
                    {t.badge != null && (
                      <span className="chip measured">{t.badge}</span>
                    )}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1 shrink-0 pl-2">
                <button
                  type="button"
                  onClick={() => setWorkspace(layout.workspace === 'watchlist' ? 'standard' : 'watchlist')}
                  aria-pressed={layout.workspace === 'watchlist'}
                  title="Mostrar u ocultar panel de Watchlist (tecla F)"
                  className="hidden lg:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-chip border border-rule bg-paper-2 text-[11px] text-muted hover:text-ink cursor-pointer"
                >
                  <PanelLeft size={12} aria-hidden="true" />
                  <span className="hidden xl:inline">Watchlist</span>
                </button>
                <button
                  type="button"
                  onClick={toggleChart}
                  aria-pressed={showChart}
                  aria-label={showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'}
                  title={showChart ? 'Ocultar gráfico (tecla G)' : 'Mostrar gráfico (tecla G)'}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-chip border border-rule bg-paper-2 text-[11px] text-muted hover:text-ink cursor-pointer"
                >
                  <CandlestickChart size={12} aria-hidden="true" />
                  <span className="hidden xl:inline">{showChart ? 'Gráfico' : 'Mostrar'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => updateLayout((p) => ({ ...p, dockCollapsed: !p.dockCollapsed }))}
                  aria-expanded={!layout.dockCollapsed}
                  aria-label={layout.dockCollapsed ? 'Expandir panel inferior' : 'Contraer panel inferior'}
                  title={layout.dockCollapsed ? 'Expandir panel inferior' : 'Contraer panel inferior'}
                  className="hidden lg:inline-flex p-1 rounded-chip border border-rule bg-paper-2 text-muted hover:text-ink cursor-pointer"
                >
                  {layout.dockCollapsed ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                </button>
              </div>
            </div>

            {!layout.dockCollapsed && (
            <div className="dock-body terminal-scroll" role="tabpanel">
              {activeDockTab === 'positions' && (
                <div id="positions">
                  <LivePositionsPanel
                    key={snapshot?.safety.context}
                    onCloseTarget={setTarget}
                    selectedSymbol={symbol}
                    onSelectSymbol={applySymbol}
                    onAction={handlePositionAction}
                    embedded
                  />
                </div>
              )}

              {activeDockTab === 'open' && (
                <div id="orders">
                  <OrderCenter
                    key={`open:${symbol}:${snapshot?.safety.context}`}
                    symbol={symbol}
                    clock={clock}
                    engineOnline={engineOnline}
                    orders={symbolOrderBook}
                    ordersError={symbolOrders.error}
                    ordersLoading={symbolOrders.loading}
                    onRefreshOrders={symbolOrders.refresh}
                    onReviewEntryCancellation={() => setTarget({ scope: 'CANCEL' })}
                    view="open"
                    embedded
                  />
                </div>
              )}

              {activeDockTab === 'conditional' && (
                <div id="orders-conditional">
                  <OrderCenter
                    key={`cond:${symbol}:${snapshot?.safety.context}`}
                    symbol={symbol}
                    clock={clock}
                    engineOnline={engineOnline}
                    orders={symbolOrderBook}
                    ordersError={symbolOrders.error}
                    ordersLoading={symbolOrders.loading}
                    onRefreshOrders={symbolOrders.refresh}
                    onReviewEntryCancellation={() => setTarget({ scope: 'CANCEL' })}
                    view="conditional"
                    embedded
                  />
                </div>
              )}

              {activeDockTab === 'plan' && (
                <EntrySummary plan={verified ? plan : null} snapshot={verified ? snapshot : null} />
              )}

              {activeDockTab === 'history' && (
                <div id="orders-history">
                  <OrderCenter
                    key={`hist:${symbol}:${snapshot?.safety.context}`}
                    symbol={symbol}
                    clock={clock}
                    engineOnline={engineOnline}
                    orders={symbolOrderBook}
                    ordersError={symbolOrders.error}
                    ordersLoading={symbolOrders.loading}
                    onRefreshOrders={symbolOrders.refresh}
                    onReviewEntryCancellation={() => setTarget({ scope: 'CANCEL' })}
                    view="history"
                    embedded
                  />
                </div>
              )}

              {activeDockTab === 'journal' && (
                <div id="journal">
                  <JournalPanel />
                </div>
              )}

              {activeDockTab === 'session' && (
                <div className="space-y-3">
                  <SessionPanel />
                  {snapshot && (
                    <p className="text-xs text-muted">
                      Protecciones {verified ? snapshot.active_counts.protections : '—'} / Desmontes {verified ? snapshot.active_counts.hedges : '—'} / Auto-TP {verified ? snapshot.active_counts.tp_monitors : '—'}
                    </p>
                  )}
                </div>
              )}

              {activeDockTab === 'activity' && <EngineActivityPanel />}

              {activeDockTab === 'simulation' && snapshot?.dry_run && snapshot.simulation && (
                <div id="simulation">
                  <SimulationPanel key={snapshot.safety.context} />
                </div>
              )}
            </div>
            )}
          </div>
        </section>

        {/* Right Vertical Splitter */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Redimensionar boleta de entrada"
          aria-valuemin={320}
          aria-valuemax={440}
          aria-valuenow={layout.rightWidth}
          tabIndex={0}
          onPointerDown={startDrag('right')}
          onKeyDown={onSplitterKey('right')}
          className="cockpit-splitter cockpit-splitter-v"
          title="Arrastra o usa flechas izquierda/derecha (Inicio para restablecer)"
        />

        {/* COLUMN 3: ENTRY TICKET & TOOLS */}
        <aside className="cockpit-col cockpit-ticket" id="ticket" aria-label="Boleta de ejecución">
          <ActionWorkspace
            key={`${snapshot?.safety.context}:${snapshot?.safety.account}:${snapshot?.dry_run}`}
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
        </aside>
      </div>

      {/* MOBILE BOTTOM NAVIGATION (5 dedicated tabs) */}
      <nav className="mobile-bottom-nav" aria-label="Navegación móvil de la terminal">
        <div role="tablist" aria-label="Vistas móviles" className="contents">
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === 'market'}
          onClick={() => setMobileTab('market')}
        >
          <List size={17} aria-hidden="true" />
          <span>Mercado</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === 'chart'}
          onClick={() => setMobileTab('chart')}
        >
          <TrendingUp size={17} aria-hidden="true" />
          <span>Gráfico</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === 'trade'}
          onClick={() => setMobileTab('trade')}
        >
          <SlidersHorizontal size={17} aria-hidden="true" />
          <span>Operar</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === 'positions'}
          onClick={() => {
            setMobileTab('positions');
            setDockTab('positions');
          }}
        >
          <LayoutGrid size={17} aria-hidden="true" />
          <span>Posiciones{positionsCount ? ` (${positionsCount})` : ''}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === 'more'}
          onClick={() => {
            setMobileTab('more');
            if (dockTab === 'positions') setDockTab(snapshot?.dry_run ? 'simulation' : 'open');
          }}
        >
          <MoreHorizontal size={17} aria-hidden="true" />
          <span>Más</span>
        </button>
        </div>
      </nav>
    </div>
  );
}

export default function TerminalPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4 p-4">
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
