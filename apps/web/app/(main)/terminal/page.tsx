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
  Maximize2,
  Minimize2,
  List,
  MoreHorizontal,
  Radar,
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
import { ManualExits, type ManualSelection } from '@/components/terminal/ManualExits';
import { ActionWorkspace } from '@/components/terminal/ActionWorkspace';
import type { ChartDraft } from '@/components/terminal/chartPosition';
import { KpiCardSkeleton, Skeleton } from '@/components/ui/Skeleton';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { SafetyCenter } from '@/components/terminal/SafetyCenter';
import { ActivePositionBar } from '@/components/terminal/ActivePositionBar';
import { IncidentCenter } from '@/components/terminal/IncidentCenter';
import type { EntryEstimate, SafetyTarget } from '@/app/lib/engineClient';
import { amount, EntrySummary } from '@/components/terminal/EntrySummary';
import {
  formatCurrency,
  formatExposure,
  formatPercentage,
  formatPnL,
  formatPrice,
  formatTimestamp,
  useNumberLocale,
} from '@/app/lib/financialFormatters';
import { MarketWorkspace } from '@/components/terminal/MarketWorkspace';
import { useMarketQuotes, quoteIsFresh } from '@/app/hooks/useMarketQuotes';
import { OrderCenter } from '@/components/terminal/OrderCenter';
import { ShortcutHelp } from '@/components/terminal/ShortcutHelp';
import { SessionPanel } from '@/components/terminal/SessionPanel';
import { SimulationPanel } from '@/components/terminal/SimulationPanel';
import { JournalPanel } from '@/components/terminal/JournalPanel';
import { EngineActivityPanel } from '@/components/terminal/EngineActivityPanel';
import { shortcutBlocked } from '@/components/terminal/shortcuts';
import { orderBookIsVerified, useSymbolOrders } from '@/app/hooks/useSymbolOrders';
import './terminal.css';

const CHART_STORAGE_KEY = 'regrow.terminal.showChart';
const LAYOUT_STORAGE_KEY = 'regrow.terminal.layout.v3';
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

type WorkspacePreset = 'trading' | 'analysis' | 'focus';
type DensityMode = 'auto' | 'compact' | 'comfortable';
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
  radar: boolean;
  dockCollapsed: boolean;
  density: DensityMode;
}

const DEFAULT_LAYOUT: LayoutPrefs = {
  leftWidth: 232,
  rightWidth: 320,
  dockHeight: 188,
  workspace: 'trading',
  radar: true,
  dockCollapsed: false,
  density: 'auto',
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
      workspace: parsed.workspace === 'analysis' || parsed.workspace === 'focus' ? parsed.workspace : 'trading',
      radar: parsed.radar !== false,
      dockCollapsed: typeof parsed.dockCollapsed === 'boolean' ? parsed.dockCollapsed : false,
      density: parsed.density === 'compact' || parsed.density === 'comfortable' ? parsed.density : 'auto',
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
  const { snapshot, engineOnline, refreshSnapshot, radarAlerts } = useEngine();
  const [localeMode, setLocaleMode] = useNumberLocale();
  const [entryToReview, setEntryToReview] = useState<{ client_id: string; symbol: string; context: string } | null>(null);
  if (entryToReview && (!engineOnline || snapshot?.safety.context !== entryToReview.context ||
      !snapshot.pending_entries.some(e => e.client_id === entryToReview.client_id && e.status === 'REVIEW'))) {
    setEntryToReview(null);
  }
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [target, setTarget] = useState<SafetyTarget | null>(null);
  const [manual,setManual] = useState<ManualSelection|null>(null);
  const [expandedDock,setExpandedDock] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [symbolPickerOpen, setSymbolPickerOpen] = useState(false);
  const [mobilePosSheetOpen, setMobilePosSheetOpen] = useState(false);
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

  const toggleRadar = useCallback(() => {
    updateLayout((prev) => prev.workspace === 'focus'
      ? { ...prev, workspace: 'analysis', radar: true }
      : { ...prev, radar: !prev.radar });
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

  const chartPreferred = useSyncExternalStore(
    subscribeChartPref,
    getChartPrefSnapshot,
    () => true
  );
  const showChart = chartPreferred || layout.workspace !== 'trading';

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
  const clockRef = useRef(clock);
  useEffect(() => {
    clockRef.current = clock;
  }, [clock]);
  useEffect(() => {
    // Mantener el reloj local por debajo de la tolerancia futura (1500 ms) de quoteIsFresh y orderBookIsVerified
    // para que las cotizaciones en tiempo real nunca se descarten falsamente como "futuras".
    const timer = setInterval(() => {
      const now = Date.now();
      clockRef.current = now;
      setClock(now);
    }, 1000);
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
  const [chartDraft,setChartDraft] = useState<ChartDraft | null>(null);
  if (chartDraft && (chartDraft.symbol !== symbol || chartDraft.context !== snapshot?.safety.context)) setChartDraft(null);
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

  useEffect(() => {
    const now = Date.now();
    if (now - clockRef.current >= 250) {
      queueMicrotask(() => {
        const current = Date.now();
        clockRef.current = current;
        setClock(current);
      });
    }
  }, [quotesState.asOf, symbolOrderBook?.as_of]);

  const handleLastPrice = useCallback((sym: string, price: number, time: number) => {
    const now = Date.now();
    if (now - clockRef.current >= 250) {
      clockRef.current = now;
      setClock(now);
    }
    setTicker((old) => (old?.symbol === sym && old.time > time ? old : { symbol: sym, price, time }));
  }, []);

  const chartLines = useMemo(() => {
    const lines: ChartPriceLineSpec[] = [];
    const sourceLabel = snapshot?.dry_run ? 'Simulación' : 'Binance';
    if (currentPosition?.long) {
      lines.push({
        price: currentPosition.long.entryPrice,
        manualEntry: verified && !currentPosition.short,
        title: `${verified ? snapshot.dry_run ? 'Sim. ' : '' : 'Sin verificar '}LONG ${currentPosition.long.amount}`,
        pnl: verified ? currentPosition.long.unrealizedProfit : undefined,
        group: 'position',
        panel: 'positions',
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
        manualEntry: verified && !currentPosition.long,
        title: `${verified ? snapshot.dry_run ? 'Sim. ' : '' : 'Sin verificar '}SHORT ${currentPosition.short.amount}`,
        pnl: verified ? currentPosition.short.unrealizedProfit : undefined,
        group: 'position',
        panel: 'positions',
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

    const actualOrders = verified && snapshot.dry_run
      ? snapshot.simulation?.open_orders?.filter(order => order.symbol === symbol) ?? []
      : ordersVerified && symbolOrderBook
      ? [...symbolOrderBook.open_orders, ...symbolOrderBook.open_algos]
      : [];

    if (currentPosition?.protection) {
      const exits = currentPosition.protection.exit_strategy;
      if (!ordersVerified && !actualOrders.some(o => o.role === 'coverage')) {
        const confirmed = verified && currentPosition.protection.confirmed;
        lines.push({
          price: currentPosition.protection.trigger_price,
          title: `${confirmed ? `${sourceLabel} · ` : 'Sin verificar · '}Cobertura`,
          basis: confirmed ? 'confirmed' : 'unverified',
          role: 'cool',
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
    if (currentPosition?.hedge?.sl_price && !ordersVerified && !actualOrders.some(o => o.role === 'hedge_sl')) {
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
      if (!ordersVerified && !hasTpOrder) {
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

    for (const order of currentPosition?.manual_exits ?? []) {
      const leg=order.direction==='LONG'?currentPosition?.long:currentPosition?.short;
      const stop=order.role==='sl';
      lines.push({
        price:Number(order.price), title:`${stop?'SL':'TP'} ${order.quantity}`,
        role:stop?'bad':'ok', group:stop?'coverage':'tp', dashed:true,
        panel:snapshot?.dry_run?'simulation':'conditional', basis:verified?'confirmed':'unverified',
        exit:verified && leg && !snapshot.safety.automation ? {
          manual:order, role:stop?'manual_sl':'manual_tp', order_id:order.id, previous:order.price,
          entry:leg.entryPrice, quantity:Number(order.quantity), direction:order.direction,
        }:undefined,
      });
    }
    for (const order of actualOrders) {
      if (order.role==='manual_tp'||order.role==='manual_sl') continue;
      const rawPrice = order.trigger_price && Number(order.trigger_price) > 0
        ? order.trigger_price
        : order.price && Number(order.price) > 0 ? order.price : null;
      const price = rawPrice === null ? null : Number(rawPrice);
      if (price === null || !Number.isFinite(price) || price <= 0) continue;
      const own = !('owner' in order) || order.owner === 'own';
      const simulatedStop = snapshot?.dry_run && snapshot.simulation?.config?.hedge_mode === false &&
        order.role === 'coverage' && !currentPosition?.protection?.exit_strategy;
      const direction = order.side === 'SELL' ? 'LONG' : order.side === 'BUY' ? 'SHORT' : null;
      const leg = direction === 'LONG' ? currentPosition?.long : currentPosition?.short;
      const exitRole = simulatedStop ? 'sl'
        : order.role === 'hedge_sl' && currentPosition?.hedge?.sl_confirmed &&
          currentPosition.hedge.sl_order_id === order.id ? 'hedge_sl'
        : order.role === 'hedge_tp' && currentPosition?.hedge?.tp_order_id === order.id ? 'hedge_tp'
        : order.role === 'tp' && currentPosition?.tp?.confirmed && currentPosition.tp.order_id === order.id ? 'tp' : null;
      const role: PriceLineRole = simulatedStop ? 'bad' : order.role === 'coverage' ? 'cool'
        : order.role === 'hedge_sl' ? 'bad'
        : order.role === 'tp' || order.role === 'hedge_tp' ? 'ok'
        : 'accent';
      const label = simulatedStop ? 'SL' : own ? order.role_label : `Externa ${order.type ?? ''}`.trim();
      lines.push({
        price,
        exit: verified && own && order.status==='NEW' && exitRole && direction && leg && rawPrice &&
          (exitRole.endsWith('sl') || Number(order.quantity)>0) &&
          currentPosition?.phase !== 'REVIEW' && !snapshot.safety.automation && Number.isSafeInteger(order.id) &&
          (simulatedStop || order.position_side===direction) ? {
            symbol, order_id:order.id, role:exitRole, direction, previous:rawPrice, dry_run:snapshot.dry_run,
            context:snapshot.safety.context, account:snapshot.safety.account, entry:leg.entryPrice,
            quantity:exitRole.endsWith('sl') ? Math.abs(leg.amount) : Number(order.quantity),
          } : undefined,
        title: `${snapshot?.dry_run ? 'Sim. ' : ''}${label}${order.side ? ` ${order.side}` : ''}${order.quantity ? ` ${order.quantity}` : ''}`,
        group: !own ? 'external' : order.role === 'coverage' || order.role === 'hedge_sl' ? 'coverage'
          : order.role === 'tp' || order.role === 'hedge_tp' ? 'tp'
          : order.role === 'rebuy' || order.role === 'grid' ? 'rebuy' : 'order',
        panel: snapshot?.dry_run ? 'simulation' : order.kind === 'algo' ? 'conditional' : 'open',
        dashed: true,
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
  }, [currentPosition, preview, symbol, activeTab, plan, verified, ordersVerified, symbolOrderBook, snapshot]);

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
    setExpandedDock(false);
    updateLayout({ workspace: 'trading' });
    setSymbol(sym);
    setActiveTab(tab);
    if (sym !== symbol) setPickedChartPrice(null);
    setPreview(null);
    setMobileTab('trade');
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shortcutBlocked(event)) return;
      if (event.key==='Escape') setExpandedDock(false);
      const key = event.key.toLowerCase();
      if (key === 'escape' && layout.workspace !== 'trading') {
        updateLayout({ workspace: 'trading' });
      } else if (key === 'g' && layout.workspace === 'trading') {
        event.preventDefault();
        toggleChart();
      } else if (key === 'f') {
        event.preventDefault();
        toggleRadar();
      } else if (event.key === '/') {
        event.preventDefault();
        setSymbolPickerOpen(true);
      } else if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleChart, toggleRadar, updateLayout, layout.workspace]);

  // Drag & keyboard handlers for splitters
  const startDrag = (axis: 'left' | 'right' | 'dock') => (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startLayout = layout;
    const onMove = (e: PointerEvent) => {
      if (axis === 'left') {
        updateLayout({ leftWidth: clamp(startLayout.leftWidth - (e.clientX - startX), 216, 360) });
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
      updateLayout((p) => ({ ...p, leftWidth: clamp(p.leftWidth + (e.key === 'ArrowLeft' ? step : -step), 216, 360) }));
    } else if (axis === 'right' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      updateLayout((p) => ({ ...p, rightWidth: clamp(p.rightWidth + (e.key === 'ArrowLeft' ? step : -step), 320, 440) }));
    } else if (axis === 'dock' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      updateLayout((p) => ({ ...p, dockCollapsed: false, dockHeight: clamp(p.dockHeight + (e.key === 'ArrowUp' ? step : -step), 150, 500) }));
    }
  };

  const acc = verified ? snapshot.account : null;
  const usedMarginPct = acc && acc.marginBalance > 0 && Number.isFinite(acc.initialMargin)
    ? (acc.initialMargin / acc.marginBalance) * 100
    : null;
  const uPnl = acc?.unrealizedProfit ?? 0;
  const marginTooltip = acc
    ? [
        `Billetera: ${formatCurrency(acc.walletBalance, { digits: 2, unit: 'USDT', mode: localeMode })}`,
        `Patrimonio (marginBalance): ${formatCurrency(acc.marginBalance, { digits: 2, unit: 'USDT', mode: localeMode })}`,
        `Disponible: ${formatCurrency(acc.availableBalance, { digits: 2, unit: 'USDT', mode: localeMode })}`,
        `Margen inicial usado: ${formatCurrency(acc.initialMargin, { digits: 2, unit: 'USDT', mode: localeMode })} (${usedMarginPct != null ? formatPercentage(usedMarginPct, { digits: 2, mode: localeMode }) : 'Sin verificar'})`,
        `Fórmula: initialMargin / marginBalance × 100 (no es margin ratio ni distancia de liquidación).`,
        ...(acc.maintMargin != null ? [`Margen de mantenimiento: ${formatCurrency(acc.maintMargin, { digits: 2, unit: 'USDT', mode: localeMode })}`] : []),
        ...(acc.marginRatio != null ? [`Margin ratio Binance: ${formatPercentage(acc.marginRatio, { digits: 2, mode: localeMode })}`] : []),
        `Fuente: ${snapshot?.dry_run ? 'Cartera simulada local' : 'Binance Futures'} · Actualizado ${formatTimestamp(snapshot?.as_of, { mode: localeMode })}`,
      ].join('\n')
    : 'Cuenta sin verificar. No se asume 0 % de margen utilizado.';
  const openOrdersCount = ordersVerified && symbolOrderBook ? symbolOrderBook.open_orders.length : null;
  const condOrdersCount = ordersVerified && symbolOrderBook ? symbolOrderBook.open_algos.length : null;
  const positionsCount = verified ? snapshot.active_counts.positions : null;
  const age = ticker?.symbol === symbol && clock && ticker.time <= clock + 1500
    ? Math.max(0, Math.floor((clock - ticker.time) / 1000))
    : null;

  const activeDockTab: DockTab = !snapshot?.dry_run && dockTab === 'simulation' ? 'positions' : dockTab;

  const cockpitStyle = {
    '--left-col': `${layout.leftWidth}px`,
    '--right-col': `${layout.rightWidth}px`,
    '--dock-h': `${layout.dockHeight}px`,
  } as CSSProperties;

  const dockTabs: { id: DockTab; label: string; badge?: string | number | null }[] = [
    { id: 'positions', label: 'Posiciones', badge: positionsCount },
    { id: 'open', label: 'Órdenes abiertas', badge: snapshot?.dry_run ? null : openOrdersCount ?? '—' },
    { id: 'conditional', label: 'Condicionales', badge: snapshot?.dry_run ? null : condOrdersCount ?? '—' },
    { id: 'plan', label: 'Plan' },
    { id: 'history', label: 'Historial' },
    { id: 'journal', label: 'Diario', badge: snapshot?.journal?.length ?? null },
    { id: 'session', label: 'Sesión' },
    { id: 'activity', label: 'Actividad' },
    ...(snapshot?.dry_run && snapshot.simulation ? [{ id: 'simulation' as const, label: 'Simulador' }] : []),
  ];

  const radarVisible = layout.radar && layout.workspace !== 'focus';
  const showWatchlistColumn = radarVisible || mobileTab === 'market';
  const radarCount = new Set(radarAlerts.map(a => a.symbol)).size;
  const openPanel = (tab: DockTab) => {
    setDockTab(tab);
    updateLayout({ workspace: 'trading', dockCollapsed: false });
    setMobileTab(tab === 'positions' ? 'positions' : 'more');
  };

  const cycleDensity = () => {
    const order: DensityMode[] = ['auto', 'compact', 'comfortable'];
    const next = order[(order.indexOf(layout.density) + 1) % order.length];
    updateLayout({ density: next });
  };

  return (
    <div className="terminal-layout" data-mobile-tab={mobileTab} data-density={layout.density} style={cockpitStyle}>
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
              {ticker?.symbol === symbol ? formatPrice(ticker.price, { mode: localeMode }) : '—'}
            </span>
            <span className="text-[10px] text-muted measured whitespace-nowrap">
              {age === null ? 'sin datos' : `${age}s`}{!livePrice && ' · bloqueado'}
            </span>
          </div>

          {/* Métricas financieras inline con divisores (Disponible y Margen utilizado estrictamente diferenciados) */}
          <dl className="ticker-stats-strip" aria-label="Cuenta de futuros en USDT">
            {verified && currentPosition?.markPrice != null && (
              <div className="ticker-stat ticker-stat-lg">
                <dt>{snapshot.dry_run ? 'Ref.' : 'Mark'}</dt>
                <dd>{formatPrice(currentPosition.markPrice, { mode: localeMode })}</dd>
              </div>
            )}
            <div className="ticker-stat" title={marginTooltip}>
              <dt>Patrimonio</dt>
              <dd>{formatCurrency(acc?.marginBalance, { digits: 2, mode: localeMode })} <span className="text-[9px] text-muted font-normal">USDT</span></dd>
            </div>
            <div className="ticker-stat" title={marginTooltip}>
              <dt>Disponible</dt>
              <dd>{formatCurrency(acc?.availableBalance, { digits: 2, mode: localeMode })} <span className="text-[9px] text-muted font-normal">USDT</span></dd>
            </div>
            <div className="ticker-stat ticker-stat-lg" title={marginTooltip}>
              <dt>Margen usado</dt>
              <dd>{usedMarginPct != null ? formatPercentage(usedMarginPct, { digits: 2, mode: localeMode }) : 'Sin verificar'}</dd>
            </div>
            <div className="ticker-stat">
              <dt>PnL flotante</dt>
              <dd className={uPnl > 0 ? 'text-ok' : uPnl < 0 ? 'text-bad' : ''}>
                {acc ? formatPnL(acc.unrealizedProfit, { digits: 2, mode: localeMode }) : '—'}
              </dd>
            </div>
            <div className="ticker-stat ticker-stat-xl">
              <dt>Riesgo abierto</dt>
              <dd>{formatCurrency(verified ? snapshot.safety.exposure?.open : null, { digits: 2, mode: localeMode })} <span className="text-[9px] text-muted font-normal">USDT</span></dd>
            </div>
            <div className="ticker-stat ticker-stat-2xl">
              <dt>Exposición B / N</dt>
              <dd>{formatExposure(verified ? snapshot.safety.exposure?.gross : null, verified ? snapshot.safety.exposure?.net : null, { digits: 2, mode: localeMode })}</dd>
            </div>
          </dl>
        </div>

        {/* Controles rápidos de vista, sesión y seguridad (Emergencia siempre a 1 clic) */}
        <div className="ticker-controls-group">
          <div className="workspace-modes hidden lg:inline-flex" role="group" aria-label="Modo de espacio de trabajo">
            {(
              [
                ['trading', 'Trading'],
                ['analysis', 'Análisis'],
                ['focus', 'Enfoque'],
              ] as [WorkspacePreset, string][]
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={layout.workspace === id}
                onClick={() => updateLayout({ workspace: id, ...(id === 'analysis' ? { radar: true } : {}) })}
                className={`px-2 py-0.5 rounded-chip text-[11px] font-medium cursor-pointer transition-colors ${
                  layout.workspace === id ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" aria-pressed={radarVisible} onClick={toggleRadar}
            className="radar-toggle hidden lg:inline-flex" title="Mostrar u ocultar radar (F)">
            <Radar size={15} /> Radar <span className="measured">{radarCount}</span>
          </button>

          <SessionPanel pill />

          <SafetyCenter
            target={target}
            onTarget={setTarget}
            clock={clock}
            inline
            externalOpen={safetyOpen}
            onExternalOpenChange={setSafetyOpen}
          />

          <button type="button" className="p-1.5 cursor-pointer text-muted hover:text-ink" aria-label="Preferencias de la terminal" popoverTarget="terminal-options">
            <SlidersHorizontal size={15} />
          </button>
          <div id="terminal-options" popover="auto" className="terminal-options">
          <button
            type="button"
            onClick={cycleDensity}
            className="hidden xl:inline-flex items-center px-1.5 min-h-7 rounded-pill border border-rule bg-paper-3 text-[10px] text-muted hover:text-ink cursor-pointer"
            title={`Densidad visual: ${layout.density === 'auto' ? 'Automática' : layout.density === 'compact' ? 'Compacta' : 'Confortable'}. Clic para cambiar.`}
            aria-label="Cambiar densidad visual"
          >
            Densidad: {layout.density === 'auto' ? 'Automática' : layout.density === 'compact' ? 'Compacta' : 'Confortable'}
          </button>
          <button
            type="button"
            onClick={() => setLocaleMode(localeMode === 'es' ? 'intl' : 'es')}
            className="hidden xl:inline-flex items-center px-1.5 min-h-7 rounded-pill border border-rule bg-paper-3 text-[10px] measured text-muted hover:text-ink cursor-pointer"
            title={localeMode === 'es' ? 'Formato español (81.200,50). Clic para formato internacional (81,200.50).' : 'Formato internacional (81,200.50). Clic para formato español (81.200,50).'}
            aria-label="Cambiar formato numérico regional"
          >
            Formato: {localeMode === 'es' ? '81.200,50' : '81,200.50'}
          </button>
          <button
            type="button"
            onClick={resetLayout}
            className="desktop-only-control hidden xl:inline-flex p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title="Restablecer tamaños de paneles"
            aria-label="Restablecer layout"
          >
            <RotateCcw size={13} aria-hidden="true" /> Restablecer paneles
          </button>
          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            aria-label="Atajos de teclado"
            title="Atajos de teclado (?)"
            className="hidden sm:inline-flex p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
          >
            <Keyboard size={13} aria-hidden="true" /> Atajos de teclado
          </button>
          </div>
        </div>
      </div>

      {shortcutsOpen && <ShortcutHelp onClose={() => setShortcutsOpen(false)} />}

      {/* CENTRO UNIFICADO DE INCIDENCIAS (1 línea priorizada + panel lateral; 0px cuando está sano) */}
      <IncidentCenter
        clock={clock}
        reviewError={reviewError}
        onOpenSafety={() => setSafetyOpen(true)}
        onConfirmEntryReview={setEntryToReview}
        onSelectSymbol={applySymbol}
        onOpenSessionTab={() => openPanel('session')}
      />

      <ConfirmModal
        isOpen={entryToReview !== null}
        title={`Confirmar revisión de ${entryToReview?.symbol ?? ''}`}
        description="Comprueba en Binance la entrada, la posición y las órdenes de protección. Confirma solo cuando hayas resuelto cualquier exposición pendiente. Esto desbloquea nuevas entradas y no envía órdenes."
        variant="warning"
        loading={reviewBusy}
        onClose={() => setEntryToReview(null)}
        onConfirm={confirmEntryReview}
      />

      <div className="terminal-grid" data-workspace={layout.workspace} data-radar={radarVisible} data-chart={showChart}>
        {showWatchlistColumn && (
          <>
            <aside className="cockpit-col cockpit-watchlist terminal-scroll" aria-label="Radar y listas de mercado">
              <MarketWorkspace
                initialView="radar"
                symbol={symbol}
                engineOnline={engineOnline}
                snapshot={snapshot}
                clock={clock}
                quotesState={quotesState}
                onApplySymbol={(next) => {
                  applySymbol(next);
                  if (!showChart) toggleChart();
                  setMobileTab('chart');
                }}
                onCustomSymbolsChange={setCustomSymbols}
              />
            </aside>
            {radarVisible && (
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
                headerPrice={tickerPrice}
                headerPriceAge={age}
                confirmedLabel={snapshot?.dry_run ? 'la cartera simulada' : 'Binance'}
                onLastPrice={handleLastPrice}
                onSelectPrice={setPickedChartPrice}
                onInspect={openPanel}
                onExitRefresh={()=>{ symbolOrders.refresh(); void refreshSnapshot(); }}
                onManual={(order,price)=>{
                  if (verified && currentPosition) setManual({position:currentPosition,context:snapshot.safety.context,dry:snapshot.dry_run,order,price});
                }}
                wallet={verified ? snapshot.account?.walletBalance : null}
                riskPct={snapshot?.config.risk_pct}
                onPrepare={verified ? (drawing,riskUsdt)=>{
                  setPickedChartPrice(null);
                  setPreview(null);
                  setEstimate(null);
                  setChartDraft({symbol,context:snapshot.safety.context,drawing,riskUsdt});
                  setActiveTab('entry');
                  setMobileTab('trade');
                  updateLayout({workspace:'trading'});
                } : undefined}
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

          {/* Barra contextual de posición activa: siempre visible debajo del gráfico sin perder el contexto */}
          {(layout.dockCollapsed || !showChart) && <ActivePositionBar
            symbol={symbol}
            position={currentPosition}
            allPositions={snapshot?.positions ?? []}
            livePrice={livePrice}
            verified={verified}
            dryRun={!!snapshot?.dry_run}
            onCloseTarget={setTarget}
            onSelectSymbol={applySymbol}
            onManageTab={handlePositionAction}
            onShowDetails={() => {
              setDockTab('positions');
              updateLayout({ dockCollapsed: false });
            }}
          />}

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
          <div className="bottom-dock" data-expanded={expandedDock} data-collapsed={layout.dockCollapsed ? 'true' : 'false'}>
            <div className="dock-tabs-bar">
              <div className="flex items-center gap-0.5" role="tablist" aria-label="Paneles operativos inferiores">
                {dockTabs.slice(0, 3).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={activeDockTab === t.id}
                    onClick={() => {
                      openPanel(t.id);
                    }}
                    className="dock-tab-btn"
                  >
                    <span title={t.id === 'positions' ? 'Todas las posiciones' : `Solo ${symbol}`}>{t.label}</span>
                    {t.badge != null && (
                      <span className="measured">({t.badge})</span>
                    )}
                  </button>
                ))}
              </div>
              <select className="dock-more" aria-label="Más paneles" value={dockTabs.slice(3).some(t => t.id === activeDockTab) && !layout.dockCollapsed ? activeDockTab : ''}
                onChange={e => openPanel(e.target.value as DockTab)}>
                <option value="" disabled>Más</option>
                {dockTabs.slice(3).map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
              <span className="dock-scope text-muted text-[11px]">{snapshot?.dry_run ? 'Órdenes virtuales en Simulador' : `Órdenes de ${symbol}`}</span>

              <div className="flex items-center gap-1 shrink-0 pl-2">
                {activeDockTab === 'positions' && !layout.dockCollapsed && !!snapshot?.positions.length && (
                  <button type="button" popoverTarget="position-filters" className="dock-filter px-2 text-xs text-muted hover:text-ink cursor-pointer">
                    Filtros
                  </button>
                )}
                {!layout.dockCollapsed && <button type="button" aria-pressed={expandedDock}
                  className="dock-expand inline-flex p-1 text-muted hover:text-ink cursor-pointer"
                  aria-label={expandedDock?'Restaurar panel':'Ampliar panel'} title={expandedDock?'Restaurar panel':'Ampliar panel'}
                  onClick={()=>setExpandedDock(v=>!v)}>
                  {expandedDock?<Minimize2 size={13}/>:<Maximize2 size={13}/>}
                </button>}
                <button
                  type="button"
                  onClick={toggleChart}
                  aria-pressed={showChart}
                  aria-label={showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'}
                  title={showChart ? 'Ocultar gráfico (tecla G)' : 'Mostrar gráfico (tecla G)'}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-chip border border-rule bg-paper-2 text-[11px] text-muted hover:text-ink cursor-pointer"
                >
                  <CandlestickChart size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {setExpandedDock(false);updateLayout((p) => ({ ...p, dockCollapsed: !p.dockCollapsed }));}}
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
                    onManual={position=>{
                      if (snapshot) setManual({position,context:snapshot.safety.context,dry:snapshot.dry_run});
                    }}
                    selectedSymbol={symbol}
                    onSelectSymbol={(next) => {
                      setExpandedDock(false);
                      applySymbol(next);
                      if (!showChart) toggleChart();
                      setMobileTab('chart');
                    }}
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
            chartDraft={chartDraft}
            clearChartDraft={()=>setChartDraft(null)}
            activeTab={activeTab}
            onTabChange={(tab) => {
              setActiveTab(tab);
              if (layout.workspace !== 'trading') updateLayout({ workspace: 'trading' });
              if (window.matchMedia('(max-width: 859px)').matches) setMobileTab('trade');
            }}
            position={currentPosition}
            onCloseTarget={setTarget}
            onManual={()=>{
              if (verified && currentPosition) setManual({position:currentPosition,context:snapshot.safety.context,dry:snapshot.dry_run});
            }}
            onPreviewLinesChange={updatePreviewLines}
            onEstimate={setEstimate}
            clock={clock}
          />
        </aside>
      </div>

      {manual && <ManualExits selection={manual} close={()=>setManual(null)}
        refresh={()=>{symbolOrders.refresh();void refreshSnapshot();}}
        strategy={()=>{handlePositionAction(manual.position.symbol,'tp');setManual(null);}}
        chart={()=>{
          applySymbol(manual.position.symbol);
          setExpandedDock(false);
          if (!showChart) toggleChart();
          setMobileTab('chart');
          setManual(null);
        }}/>}

      {/* CÁPSULA MÓVIL DE POSICIÓN ACTIVA EN VISTA GRÁFICO + HOJA INFERIOR SEGURA */}
      {mobileTab === 'chart' && currentPosition && (currentPosition.long || currentPosition.short) && (
        <div className="mobile-chart-pos-strip" role="region" aria-label={`Resumen rápido de ${symbol}`}>
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="measured font-medium text-ink">{symbol.replace(/USDT$/, '')}</span>
              <span className={`chip ${currentPosition.long && currentPosition.short ? 'chip-accent' : currentPosition.long ? 'chip-ok' : 'chip-bad'}`}>
                {currentPosition.long && currentPosition.short ? 'L+S' : currentPosition.long ? 'LONG' : 'SHORT'}
                {currentPosition.leverage ? ` ${currentPosition.leverage}×` : ''}
              </span>
              <span className={`measured font-medium ${currentPosition.unrealizedProfit > 0 ? 'text-ok' : currentPosition.unrealizedProfit < 0 ? 'text-bad' : 'text-ink'}`}>
                {verified ? formatPnL(currentPosition.unrealizedProfit, { digits: 2, unit: 'USDT', mode: localeMode }) : '—'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setMobilePosSheetOpen(true)}
              className="btn-quiet min-h-10 px-3 text-xs shrink-0"
            >
              Gestionar
            </button>
          </div>
        </div>
      )}

      {mobilePosSheetOpen && currentPosition && (currentPosition.long || currentPosition.short) && (
        <div className="fixed inset-0 z-[430] flex items-end min-[860px]:hidden">
          <div className="fixed inset-0 bg-paper-3/80" onClick={() => setMobilePosSheetOpen(false)} />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Gestionar posición ${symbol}`}
            className="mobile-pos-sheet relative z-10 w-full rounded-t-card border-t border-rule-2 bg-paper-2 p-4 space-y-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2 border-b border-rule pb-2.5">
              <div>
                <h2 className="text-sm font-medium text-ink measured">{symbol}</h2>
                <p className="text-[11px] text-muted">
                  PnL: <span className={`measured ${currentPosition.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                    {verified ? formatPnL(currentPosition.unrealizedProfit, { digits: 2, unit: 'USDT', mode: localeMode }) : 'Sin verificar'}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMobilePosSheetOpen(false)}
                className="btn-quiet min-h-10 px-3"
              >
                Cerrar
              </button>
            </div>

            <div className="space-y-1.5">
              {currentPosition.long && (
                <div className="flex items-center justify-between rounded-pill border border-rule bg-paper-3 px-3 py-2">
                  <span className="text-ok font-medium">LONG {currentPosition.long.amount} @ {formatPrice(currentPosition.long.entryPrice, { mode: localeMode })}</span>
                  <span className={`measured ${currentPosition.long.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                    {formatPnL(currentPosition.long.unrealizedProfit, { digits: 2, unit: 'USDT', mode: localeMode })}
                  </span>
                </div>
              )}
              {currentPosition.short && (
                <div className="flex items-center justify-between rounded-pill border border-rule bg-paper-3 px-3 py-2">
                  <span className="text-bad font-medium">SHORT {currentPosition.short.amount} @ {formatPrice(currentPosition.short.entryPrice, { mode: localeMode })}</span>
                  <span className={`measured ${currentPosition.short.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                    {formatPnL(currentPosition.short.unrealizedProfit, { digits: 2, unit: 'USDT', mode: localeMode })}
                  </span>
                </div>
              )}
              {currentPosition.protection && (
                <p className="text-[11px] text-muted">
                  Cobertura registrada: gatillo <span className="measured text-accent">{formatPrice(currentPosition.protection.trigger_price, { mode: localeMode })}</span> ({currentPosition.protection.confirmed ? 'confirmada' : 'pendiente de verificar'}).
                </p>
              )}
            </div>

            {currentPosition.long && currentPosition.short ? (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  className="btn-quiet min-h-11"
                  onClick={() => {
                    setMobilePosSheetOpen(false);
                    handlePositionAction(symbol, 'hedge');
                  }}
                >
                  Gestionar cobertura
                </button>
                <button
                  type="button"
                  disabled={!verified}
                  className="btn-danger min-h-11"
                  onClick={() => {
                    setMobilePosSheetOpen(false);
                    setTarget({ scope: 'SYMBOL', symbol });
                  }}
                >
                  Revisar cierre ambas
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-[11px] text-muted">Revisar reducción segura (requiere confirmación):</p>
                <div className="grid grid-cols-4 gap-1.5">
                  {([25, 50, 75, 100] as const).map((pct) => {
                    const legSide = (currentPosition.long ?? currentPosition.short)!.side;
                    return (
                      <button
                        key={pct}
                        type="button"
                        disabled={!verified}
                        onClick={() => {
                          setMobilePosSheetOpen(false);
                          setTarget({ scope: 'LEG', symbol, leg: legSide, percent: pct });
                        }}
                        className={`min-h-11 rounded-pill border measured font-medium cursor-pointer ${
                          pct === 100 ? 'border-bad bg-bad-soft text-bad' : 'border-rule-2 bg-paper-3 text-ink'
                        }`}
                      >
                        {pct}%
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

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
          onClick={() => {
            if (!showChart) toggleChart();
            setMobileTab('chart');
          }}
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
            openPanel('positions');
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
            openPanel(dockTab === 'positions' ? (snapshot?.dry_run ? 'simulation' : 'open') : dockTab);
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
