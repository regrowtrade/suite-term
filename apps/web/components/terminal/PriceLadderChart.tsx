'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DrawingEditor } from './DrawingEditor';
import { roundLevel, type PositionDrawing } from './chartPosition';
import { ChartExitReview, type ExitLevel } from './ChartExitReview';
import type { ManualOrder } from '@/app/lib/engineClient';
import { usePageVisible } from '@/app/hooks/usePanelRead';
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  ColorType,
  LineStyle,
  IChartApi,
  ISeriesApi,
  IPriceLine,
  ISeriesMarkersPluginApi,
  UTCTimestamp,
  Time,
} from 'lightweight-charts';
import { engineApi } from '@/app/lib/engineClient';
import {
  computeBollingerBands,
  computeEMA,
  computeEmaCross,
  computeSMA,
  INTERVAL_SECONDS,
  SessionVwapEngine,
  type OhlcCandle,
  type VwapStatus,
} from '@/app/lib/chartIndicators';
import { computeChartPriceFormat, formatPercentage, formatPnL, formatPrice, useNumberLocale } from '@/app/lib/financialFormatters';
import {
  Loader2, RefreshCw, Maximize2, Minimize2, Crosshair, RotateCcw, Eye, EyeOff, SlidersHorizontal, AlertTriangle, Layers, GripVertical,
} from 'lucide-react';
import {
  ChartDrawingOverlay,
  ChartDrawingToolbar,
  loadSymbolDrawings,
  saveSymbolDrawings,
  type ChartDrawing,
  type DrawingTool,
} from './ChartDrawingLayer';

type CandleItem = OhlcCandle;

export type PriceLineRole = 'ok' | 'bad' | 'accent' | 'cool' | 'muted';
export type PriceLineBasis = 'confirmed' | 'planned' | 'unverified';
export type PriceLineGroup = 'position' | 'order' | 'rebuy' | 'coverage' | 'tp' | 'liquidation' | 'plan' | 'external';
type LevelPanel = 'positions' | 'open' | 'conditional' | 'simulation';
type DraggableExit = ExitLevel | {
  manual: ManualOrder; role: 'manual_sl' | 'manual_tp'; order_id: string; previous: string;
  entry: number; quantity: number; direction: ManualOrder['direction'];
};

export interface ChartPriceLineSpec {
  price: number;
  title: string;
  role: PriceLineRole;
  basis: PriceLineBasis;
  group?: PriceLineGroup;
  dashed?: boolean;
  lineWidth?: 1 | 2;
  panel?: LevelPanel;
  pnl?: number;
  exit?: DraggableExit;
  manualEntry?: boolean;
}

interface PriceLadderChartProps {
  symbol: string;
  priceLines: ChartPriceLineSpec[];
  markPrice?: number | null;
  headerPrice?: number | null;
  headerPriceAge?: number | null;
  confirmedLabel?: string;
  onLastPrice?: (symbol: string, price: number, time: number) => void;
  onSelectPrice?: (price: number) => void;
  onInspect?: (panel: LevelPanel) => void;
  onExitRefresh?: () => void;
  onManual?: (order?:ManualOrder, price?:number) => void;
  wallet?: number | null;
  riskPct?: number;
  onPrepare?: (drawing: PositionDrawing, risk: number) => void;
  fillContainer?: boolean;
}

const INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'] as const;
const INTRADAY_VWAP_MAX_SEC = 14400;
const IND_STORAGE_KEY = 'regrow.terminal.indicators.v1';
const TF_STORAGE_KEY = 'regrow.terminal.timeframe.v1';
const GROUPS_STORAGE_KEY = 'regrow.terminal.levelGroups.v1';

const GROUP_LABELS: Record<PriceLineGroup, string> = {
  position: 'Posiciones',
  order: 'Órdenes de entrada',
  rebuy: 'Recompras',
  coverage: 'Coberturas',
  tp: 'Take Profit',
  liquidation: 'Liquidación',
  plan: 'Plan de entrada',
  external: 'Órdenes externas',
};

const DEFAULT_GROUPS: Record<PriceLineGroup, boolean> = {
  position: true,
  order: true,
  rebuy: true,
  coverage: true,
  tp: true,
  liquidation: true,
  plan: true,
  external: true,
};

function readLevelGroups(): Record<PriceLineGroup, boolean> {
  if (typeof window === 'undefined') return DEFAULT_GROUPS;
  try {
    const raw = window.localStorage.getItem(GROUPS_STORAGE_KEY);
    if (!raw) return DEFAULT_GROUPS;
    const parsed = JSON.parse(raw);
    return {
      position: typeof parsed.position === 'boolean' ? parsed.position : true,
      order: parsed.order !== false,
      rebuy: typeof parsed.rebuy === 'boolean' ? parsed.rebuy : true,
      coverage: typeof parsed.coverage === 'boolean' ? parsed.coverage : true,
      tp: typeof parsed.tp === 'boolean' ? parsed.tp : true,
      liquidation: typeof parsed.liquidation === 'boolean' ? parsed.liquidation : true,
      plan: typeof parsed.plan === 'boolean' ? parsed.plan : true,
      external: typeof parsed.external === 'boolean' ? parsed.external : true,
    };
  } catch {
    return DEFAULT_GROUPS;
  }
}

function inferGroup(spec: ChartPriceLineSpec): PriceLineGroup {
  if (spec.group) return spec.group;
  const t = spec.title.toLowerCase();
  if (t.includes('liq')) return 'liquidation';
  if (t.includes('externa')) return 'external';
  if (t.includes('recompra') || t.includes('grilla')) return 'rebuy';
  if (t.includes('cobertura') || t.includes('gatillo') || t.includes('sl ')) return 'coverage';
  if (t.includes('tp')) return 'tp';
  if (t.includes('posici')) return 'position';
  return 'plan';
}

function readTimeframe(): (typeof INTERVALS)[number] {
  if (typeof window === 'undefined') return '15m';
  try {
    const raw = window.localStorage.getItem(TF_STORAGE_KEY);
    return (INTERVALS as readonly string[]).includes(raw ?? '') ? (raw as (typeof INTERVALS)[number]) : '15m';
  } catch {
    return '15m';
  }
}

interface IndicatorPrefs {
  volume: boolean;
  ema: boolean;
  emaPeriod: number;
  sma: boolean;
  smaPeriod: number;
  emaCross: boolean;
  boll: boolean;
  bollPeriod: number;
  bollStd: number;
  vwap: boolean;
  showLevels: boolean;
}

const DEFAULT_IND: IndicatorPrefs = {
  volume: true,
  ema: false,
  emaPeriod: 20,
  sma: false,
  smaPeriod: 50,
  emaCross: false,
  boll: false,
  bollPeriod: 20,
  bollStd: 3,
  vwap: false,
  showLevels: true,
};

function readIndicatorPrefs(): IndicatorPrefs {
  if (typeof window === 'undefined') return DEFAULT_IND;
  try {
    const raw = window.localStorage.getItem(IND_STORAGE_KEY);
    if (!raw) return DEFAULT_IND;
    const parsed = JSON.parse(raw);
    return {
      volume: typeof parsed.volume === 'boolean' ? parsed.volume : DEFAULT_IND.volume,
      ema: typeof parsed.ema === 'boolean' ? parsed.ema : DEFAULT_IND.ema,
      emaPeriod: typeof parsed.emaPeriod === 'number' && parsed.emaPeriod >= 2 && parsed.emaPeriod <= 200 ? parsed.emaPeriod : DEFAULT_IND.emaPeriod,
      sma: typeof parsed.sma === 'boolean' ? parsed.sma : DEFAULT_IND.sma,
      smaPeriod: typeof parsed.smaPeriod === 'number' && parsed.smaPeriod >= 2 && parsed.smaPeriod <= 200 ? parsed.smaPeriod : DEFAULT_IND.smaPeriod,
      emaCross: typeof parsed.emaCross === 'boolean' ? parsed.emaCross : DEFAULT_IND.emaCross,
      boll: typeof parsed.boll === 'boolean' ? parsed.boll : DEFAULT_IND.boll,
      bollPeriod: typeof parsed.bollPeriod === 'number' && parsed.bollPeriod >= 5 && parsed.bollPeriod <= 100 ? parsed.bollPeriod : DEFAULT_IND.bollPeriod,
      bollStd: typeof parsed.bollStd === 'number' && parsed.bollStd >= 1 && parsed.bollStd <= 5 ? parsed.bollStd : DEFAULT_IND.bollStd,
      vwap: typeof parsed.vwap === 'boolean' ? parsed.vwap : DEFAULT_IND.vwap,
      showLevels: typeof parsed.showLevels === 'boolean' ? parsed.showLevels : DEFAULT_IND.showLevels,
    };
  } catch {
    return DEFAULT_IND;
  }
}

function resolveTokenColor(varName: string): string {
  if (typeof window === 'undefined') return 'rgb(20, 24, 30)';
  const probe = document.createElement('span');
  probe.style.color = `var(${varName})`;
  probe.style.position = 'fixed';
  probe.style.visibility = 'hidden';
  document.body.appendChild(probe);
  const raw = getComputedStyle(probe).color;
  probe.remove();

  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!ctx || !raw) return 'rgb(20, 24, 30)';
  ctx.fillStyle = raw;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function readChartPalette() {
  return {
    paper3: resolveTokenColor('--color-paper-3'),
    muted: resolveTokenColor('--color-muted'),
    rule: resolveTokenColor('--color-rule'),
    cool: resolveTokenColor('--color-cool'),
    ok: resolveTokenColor('--color-ok'),
    bad: resolveTokenColor('--color-bad'),
    accent: resolveTokenColor('--color-accent'),
    ink2: resolveTokenColor('--color-ink-2'),
  };
}

const ROLE_CHIP: Record<PriceLineRole, string> = {
  ok: 'chip-ok',
  bad: 'chip-bad',
  accent: 'chip-accent',
  cool: 'chip-cool',
  muted: '',
};

export const PriceLadderChart = memo(function PriceLadderChart({
  symbol,
  priceLines,
  markPrice = null,
  headerPrice = null,
  headerPriceAge = null,
  confirmedLabel = 'Binance',
  onLastPrice,
  onSelectPrice,
  onInspect,
  onExitRefresh,
  onManual,
  wallet = null,
  riskPct = 1,
  onPrepare,
  fillContainer = false,
}: PriceLadderChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const emaSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const smaSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const emaFastSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const emaSlowSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bollUpperSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bollMidSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bollLowerSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const lineRefs = useRef<IPriceLine[]>([]);
  const candlesRef = useRef<CandleItem[]>([]);
  const vwapEngineRef = useRef<SessionVwapEngine>(new SessionVwapEngine('15m'));
  const paletteRef = useRef<ReturnType<typeof readChartPalette> | null>(null);
  const pricePrecisionRef = useRef<number>(2);
  const onLastPriceRef = useRef(onLastPrice);
  const onSelectPriceRef = useRef(onSelectPrice);
  const [activeTool, setActiveTool] = useState<DrawingTool>('cursor');
  const activeToolRef = useRef<DrawingTool>('cursor');
  const [history,setHistory] = useState(() => ({
    past: [] as ChartDrawing[][], drawings: loadSymbolDrawings(symbol), future: [] as ChartDrawing[][],
  }));
  const {drawings,past,future} = history;
  const [tools,setTools] = useState({magnet:false,hidden:false,locked:false});
  const editDrawing = useRef<(() => void) | null>(null);
  const [ohlc,setOhlc] = useState<number[] | null>(null);
  const [remaining,setRemaining] = useState('');
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const selected = drawings.find(d=>d.id===selectedDrawingId);

  const [localeMode] = useNumberLocale();
  const [interval, setIntervalState] = useState<(typeof INTERVALS)[number]>(() => readTimeframe());
  const setInterval = (tf: (typeof INTERVALS)[number]) => {
    setSelectedDrawingId(null);
    setActiveTool('cursor');
    setIntervalState(tf);
    try {
      window.localStorage.setItem(TF_STORAGE_KEY, tf);
    } catch {
      // ignore
    }
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [maximized, setMaximized] = useState(false);
  const [pickedFlash, setPickedFlash] = useState<number | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  const [stream, setStream] = useState('Conectando');
  const visible = usePageVisible();
  const [candlesRev, setCandlesRev] = useState(0);
  const [ind, setInd] = useState<IndicatorPrefs>(() => readIndicatorPrefs());
  const [levelGroups, setLevelGroups] = useState<Record<PriceLineGroup, boolean>>(() => readLevelGroups());
  const [menu, setMenu] = useState<'indicators' | 'levels' | null>(null);
  useEffect(() => {
    if (!menu && !maximized) return;
    const close = (event: PointerEvent) => {
      if (!controlsRef.current?.contains(event.target as Node) && !(event.target as Element).closest('.chart-level-list')) setMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if (menu) setMenu(null);
      else setMaximized(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [menu, maximized]);
  const [vwapStatus, setVwapStatus] = useState<VwapStatus>('idle');
  const [vwapMethod, setVwapMethod] = useState<'quote_volume' | 'typical_price'>('typical_price');
  const [vwapRetryNonce, setVwapRetryNonce] = useState(0);
  const [candleBounds, setCandleBounds] = useState<{ min: number; max: number } | null>(null);
  const [chartTickSize, setChartTickSize] = useState<string | null>(null);
  const [exitReview,setExitReview] = useState<{level:ExitLevel; price:number} | null>(null);
  const [exitGhost,setExitGhost] = useState<{y:number; price:number; label:string; pnl:number} | null>(null);
  const exitDrag = useRef<{level:DraggableExit; pointer:number; start:number; offset:number; price?:number} | null>(null);
  const movedExit = useRef(false);
  const cancelExitDrag = () => {
    exitDrag.current=null;
    setExitGhost(null);
  };
  function openExit(level:DraggableExit, price:number) {
    if ('manual' in level) onManual?.(level.manual,price);
    else setExitReview({level,price});
  }
  function startExitDrag(event:React.PointerEvent<HTMLButtonElement>, level?:DraggableExit) {
    movedExit.current=false;
    if (!level || event.button!==0 || !event.isPrimary || !chartTickSize || activeTool!=='cursor' || event.shiftKey) return;
    const y=seriesRef.current?.priceToCoordinate(Number(level.previous));
    const box=containerRef.current?.getBoundingClientRect();
    if (y==null || !box) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    exitDrag.current={level,pointer:event.pointerId,start:event.clientY,offset:event.clientY-box.top-y};
  }
  function moveExit(event:React.PointerEvent<HTMLButtonElement>) {
    const drag=exitDrag.current;
    const series=seriesRef.current;
    const box=containerRef.current?.getBoundingClientRect();
    if (!drag || drag.pointer!==event.pointerId || !series || !box || Math.abs(event.clientY-drag.start)<4 && !movedExit.current) return;
    movedExit.current=true;
    const y=Math.min(box.height-25,Math.max(0,event.clientY-box.top-drag.offset));
    const price=roundLevel(series.coordinateToPrice(y) ?? 0,chartTickSize);
    if (price<=0) { cancelExitDrag(); return; }
    drag.price=price;
    const pnl=(price-drag.level.entry)*drag.level.quantity*(drag.level.direction==='LONG'?1:-1);
    setExitGhost({y:series.priceToCoordinate(price) ?? y,price,label:drag.level.role.endsWith('sl')?'SL':'TP',pnl});
  }
  useEffect(()=>{
    const escape=(e:KeyboardEvent)=>{
      if (e.key==='Escape' && exitDrag.current) { e.preventDefault(); cancelExitDrag(); }
    };
    window.addEventListener('keydown',escape,true);
    window.addEventListener('blur',cancelExitDrag);
    return ()=>{
      window.removeEventListener('keydown',escape,true);
      window.removeEventListener('blur',cancelExitDrag);
    };
  },[]);

  useEffect(()=>{
    const tags=labelsRef.current;
    if (!tags) return;
    const wheel=(event:WheelEvent)=>{
      if (event.ctrlKey || event.metaKey || !chartRef.current) return;
      const forwarded=new WheelEvent('wheel',{bubbles:true,cancelable:true,clientX:event.clientX,
        clientY:event.clientY,deltaX:event.deltaX,deltaY:event.deltaY,deltaMode:event.deltaMode,shiftKey:event.shiftKey});
      if (!chartRef.current.chartElement().dispatchEvent(forwarded)) event.preventDefault();
    };
    tags.addEventListener('wheel',wheel,{passive:false});
    return ()=>tags.removeEventListener('wheel',wheel);
  },[ind.showLevels]);

  const toggleLevelGroup = (group: PriceLineGroup) => {
    setLevelGroups((prev) => {
      const next = { ...prev, [group]: !prev[group] };
      try {
        window.localStorage.setItem(GROUPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const updateInd = (patch: Partial<IndicatorPrefs>) => {
    setInd((prev) => {
      const next = { ...prev, ...patch };
      try {
        window.localStorage.setItem(IND_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  useEffect(() => {
    onLastPriceRef.current = onLastPrice;
  }, [onLastPrice]);

  useEffect(() => {
    onSelectPriceRef.current = onSelectPrice;
  }, [onSelectPrice]);

  useEffect(() => {
    activeToolRef.current = activeTool;
  }, [activeTool]);

  const updateDrawings = useCallback((next: ChartDrawing[]) => {
    setHistory(prev=>({past:[...prev.past.slice(-49),prev.drawings],drawings:next,future:[]}));
  }, []);
  useEffect(()=>{ saveSymbolDrawings(symbol,drawings); },[symbol,drawings]);
  const travel = useCallback((undo:boolean)=>{
    setSelectedDrawingId(null);
    setActiveTool('cursor');
    setHistory(prev=>{
      const list=undo?prev.past:prev.future;
      const next=list.at(-1);
      if (!next) return prev;
      return {drawings:next,past:undo ? list.slice(0,-1) : [...prev.past,prev.drawings],
        future:undo ? [...prev.future,prev.drawings] : list.slice(0,-1)};
    });
  },[]);
  useEffect(()=>{
    const keydown=(e:KeyboardEvent)=>{
      if (e.defaultPrevented || e.altKey || (!e.ctrlKey && !e.metaKey) || tools.locked || tools.hidden ||
        (e.target instanceof HTMLElement && e.target.closest('input,select,textarea,[contenteditable]')) ||
        document.querySelector('dialog[open],[aria-modal="true"],:popover-open') || !containerRef.current?.offsetWidth) return;
      const key=e.key.toLowerCase();
      if (key!=='z' && key!=='y') return;
      e.preventDefault();
      travel(key==='z' && !e.shiftKey);
    };
    window.addEventListener('keydown',keydown);
    return ()=>window.removeEventListener('keydown',keydown);
  },[tools,travel]);

  useEffect(()=>{
    if (stream!=='En vivo' || !visible) return;
    const update=()=>{
      const last=candlesRef.current.at(-1);
      if (!last) return;
      const date = new Date(last.time*1000);
      const end = interval==='1M' ? date.setUTCMonth(date.getUTCMonth()+1)/1000 : last.time + INTERVAL_SECONDS[interval];
      const secs = Math.max(0,Math.ceil(end-Date.now()/1000));
      const pad = (n:number)=>String(n).padStart(2,'0');
      setRemaining(`${secs>=3600?`${Math.floor(secs/3600)}:`:''}${pad(Math.floor(secs/60)%60)}:${pad(secs%60)}`);
    };
    const timer=window.setInterval(update,1000);
    return ()=>window.clearInterval(timer);
  },[interval,stream,visible]);

  // 1. Inicializar instancia de TradingView Lightweight Charts (nunca se recrea en cada tick)
  useEffect(() => {
    if (!containerRef.current) return;
    const pal = readChartPalette();
    paletteRef.current = pal;
    const monoFamily = getComputedStyle(document.documentElement)
      .getPropertyValue('--font-outlier')
      .trim();

    const chart = createChart(containerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: pal.paper3 },
        textColor: pal.muted,
        fontFamily: monoFamily || 'monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { visible: false },
      },
      crosshair: {
        vertLine: { color: pal.cool, width: 1, style: LineStyle.Dashed },
        horzLine: { color: pal.cool, width: 1, style: LineStyle.Dashed },
      },
      rightPriceScale: {
        borderColor: pal.rule,
        scaleMargins: { top: 0.08, bottom: 0.14 },
        autoScale: true,
      },
      timeScale: {
        borderColor: pal.rule,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 13,
        barSpacing: 7,
        minBarSpacing: 1.5,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: {
          time: true,
          price: true,
        },
        axisDoubleClickReset: {
          time: true,
          price: true,
        },
      },
      kineticScroll: {
        touch: true,
        mouse: true,
      },
      width: containerRef.current.clientWidth || 300,
      height: containerRef.current.clientHeight || 300,
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: pal.ok,
      downColor: pal.bad,
      borderVisible: false,
      wickUpColor: pal.ok,
      wickDownColor: pal.bad,
    });

    const volSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      priceLineVisible: false,
      lastValueVisible: false,
    });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.89, bottom: 0 } });

    const emaSeries = chart.addSeries(LineSeries, {
      color: pal.cool,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const smaSeries = chart.addSeries(LineSeries, {
      color: pal.accent,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const vwapSeries = chart.addSeries(LineSeries, {
      color: pal.ink2,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const emaFastSeries = chart.addSeries(LineSeries, {
      color: '#f59e0b',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const emaSlowSeries = chart.addSeries(LineSeries, {
      color: '#a855f7',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const bollUpperSeries = chart.addSeries(LineSeries, {
      color: pal.cool,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const bollMidSeries = chart.addSeries(LineSeries, {
      color: pal.muted,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const bollLowerSeries = chart.addSeries(LineSeries, {
      color: pal.cool,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    markersRef.current = createSeriesMarkers(series, []);

    chart.subscribeCrosshairMove(param=>{
      const bar=param.seriesData.get(series);
      setOhlc(bar && 'open' in bar ? [bar.open,bar.high,bar.low,bar.close] : null);
    });
    chart.subscribeClick((param) => {
      if (activeToolRef.current !== 'cursor') return;
      if (param.sourceEvent?.shiftKey) return;
      setSelectedDrawingId(null);
      if (!param.point || !onSelectPriceRef.current) return;
      const price = series.coordinateToPrice(param.point.y);
      if (price && Number.isFinite(price) && price > 0) {
        const prec = Math.max(0, Math.min(8, pricePrecisionRef.current));
        const clean = Number(price.toFixed(prec));
        onSelectPriceRef.current(clean);
        setPickedFlash(clean);
      }
    });

    chartRef.current = chart;
    seriesRef.current = series;
    volSeriesRef.current = volSeries;
    emaSeriesRef.current = emaSeries;
    smaSeriesRef.current = smaSeries;
    emaFastSeriesRef.current = emaFastSeries;
    emaSlowSeriesRef.current = emaSlowSeries;
    bollUpperSeriesRef.current = bollUpperSeries;
    bollMidSeriesRef.current = bollMidSeries;
    bollLowerSeriesRef.current = bollLowerSeries;
    vwapSeriesRef.current = vwapSeries;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.applyOptions({ width: Math.floor(width), height: Math.floor(height) });
        } else if (width > 0) {
          chart.applyOptions({ width: Math.floor(width) });
        }
      }
    });
    resizeObserver.observe(containerRef.current);

    const modeObserver = new MutationObserver(() => {
      const nextPal = readChartPalette();
      paletteRef.current = nextPal;
      chart.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: nextPal.paper3 },
          textColor: nextPal.muted,
        },
        grid: {
          vertLines: { visible: false },
          horzLines: { visible: false },
        },
        crosshair: {
          vertLine: { color: nextPal.cool, width: 1, style: LineStyle.Dashed },
          horzLine: { color: nextPal.cool, width: 1, style: LineStyle.Dashed },
        },
        rightPriceScale: { borderColor: nextPal.rule },
        timeScale: { borderColor: nextPal.rule },
      });
      series.applyOptions({
        upColor: nextPal.ok,
        downColor: nextPal.bad,
        wickUpColor: nextPal.ok,
        wickDownColor: nextPal.bad,
      });
      emaSeries.applyOptions({ color: nextPal.cool });
      smaSeries.applyOptions({ color: nextPal.accent });
      bollUpperSeries.applyOptions({ color: nextPal.cool });
      bollMidSeries.applyOptions({ color: nextPal.muted });
      bollLowerSeries.applyOptions({ color: nextPal.cool });
      vwapSeries.applyOptions({ color: nextPal.ink2 });
      setThemeTick((t) => t + 1);
    });
    modeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-mode'],
    });

    return () => {
      modeObserver.disconnect();
      resizeObserver.disconnect();
      lineRefs.current = [];
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      volSeriesRef.current = null;
      emaSeriesRef.current = null;
      smaSeriesRef.current = null;
      emaFastSeriesRef.current = null;
      emaSlowSeriesRef.current = null;
      bollUpperSeriesRef.current = null;
      bollMidSeriesRef.current = null;
      bollLowerSeriesRef.current = null;
      markersRef.current = null;
      vwapSeriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (pickedFlash === null) return;
    const t = setTimeout(() => setPickedFlash(null), 2600);
    return () => clearTimeout(t);
  }, [pickedFlash]);

  // 2. Cargar velas históricas + WebSocket público de Binance Futures
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let lastEvent = 0;
    let lastExchangeTime = 0;
    let lastBar = 0;
    const barSeconds = INTERVAL_SECONDS[interval] ?? 900;
    const allowVwapSession = ind.vwap && barSeconds <= INTRADAY_VWAP_MAX_SEC;
    const reconnect = () => {
      if (!active || retry) return;
      setStream('Reconectando');
      ws?.close();
      retry = setTimeout(() => {
        retry = undefined;
        ws = null;
        void loadCandles();
      }, delay);
      delay = Math.min(delay * 2, 15000);
    };
    const watchdog = window.setInterval(() => {
      if (ws && Date.now() - lastEvent > 10000) reconnect();
    }, 1000);

    async function loadCandles() {
      if (!lastBar) {
        setLoading(true);
        setLivePrice(null);
        setStream('Conectando');
      }
      if (allowVwapSession) setVwapStatus('syncing');
      setError(null);
      try {
        const res = await engineApi.getKlines(symbol, interval, 240, { sessionUtc: allowVwapSession });
        if (!active || !seriesRef.current) return;
        if (res.symbol !== symbol || res.interval !== interval || !res.candles.length) {
          throw new Error('Histórico sin verificar');
        }

        candlesRef.current = res.candles;
        const engine = new SessionVwapEngine(interval);
        const vwapSource = res.session_candles && res.session_candles.length > 0
          ? [...res.candles, ...res.session_candles]
          : res.candles;
        engine.hydrate(vwapSource, {
          sessionStart: res.session_start,
          sessionCompleteHint: res.session_complete,
          methodHint: res.vwap_method,
        });
        vwapEngineRef.current = engine;
        const vState = engine.getState();
        setVwapMethod(vState.method);
        setVwapStatus(ind.vwap ? (vState.verified ? 'verified' : 'unverified') : 'idle');

        const formatted = res.candles.map((c) => ({
          time: c.time as UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }));
        const samplePrices: number[] = [];
        for (const c of res.candles.slice(-40)) {
          samplePrices.push(c.open, c.high, c.low, c.close);
        }
        const pf = computeChartPriceFormat(samplePrices, res.tick_size);
        pricePrecisionRef.current = pf.precision;
        setChartTickSize(res.tick_size ?? null);
        const seriesPriceFormat = { type: 'price' as const, precision: pf.precision, minMove: pf.minMove };
        seriesRef.current.applyOptions({ priceFormat: seriesPriceFormat });
        emaSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        smaSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        emaFastSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        emaSlowSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        bollUpperSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        bollMidSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        bollLowerSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });
        vwapSeriesRef.current?.applyOptions({ priceFormat: seriesPriceFormat });

        const range = lastBar ? chartRef.current?.timeScale().getVisibleRange() : null;
        seriesRef.current.setData(formatted);
        if (range) chartRef.current?.timeScale().setVisibleRange(range);
        else chartRef.current?.timeScale().scrollToRealTime();
        setCandlesRev((r) => r + 1);

        if (formatted.length > 0) {
          const last = formatted[formatted.length - 1].close;
          setLivePrice(last);
          lastBar = formatted[formatted.length - 1].time;
        }
        setLoading(false);

        const streamSym = symbol.toLowerCase();
        lastEvent = Date.now();
        const socket = new WebSocket(`wss://fstream.binance.com/market/ws/${streamSym}@kline_${interval}`);
        ws = socket;
        socket.onclose = () => { if (socket === ws) reconnect(); };
        socket.onerror = () => socket.close();
        socket.onmessage = (evt) => {
          if (!active || !seriesRef.current || socket !== ws || retry) return;
          try {
            const msg = JSON.parse(evt.data);
            const k = msg.k;
            if (!k || k.s !== symbol || k.i !== interval || !Number.isFinite(msg.E) ||
                msg.E <= lastExchangeTime || Date.now() - msg.E >= 10000 || msg.E > Date.now() + 1500) return;
            const bar = {
              time: Math.floor(k.t / 1000) as UTCTimestamp,
              open: parseFloat(k.o),
              high: parseFloat(k.h),
              low: parseFloat(k.l),
              close: parseFloat(k.c),
            };
            const volume = parseFloat(k.v);
            const quoteVolume = parseFloat(k.q);
            if (bar.time < lastBar || !Object.values(bar).every(v => Number.isFinite(v) && v > 0)
                || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) return;
            if (bar.time > lastBar + barSeconds) return reconnect();
            lastBar = bar.time;
            lastExchangeTime = msg.E;
            lastEvent = Date.now();
            delay = 1000;
            setStream('En vivo');
            seriesRef.current.update(bar);
            const nextCandle: CandleItem = {
              time: Number(bar.time),
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
              quote_volume: Number.isFinite(quoteVolume) && quoteVolume >= 0 ? quoteVolume : 0,
            };
            const list = candlesRef.current;
            if (list.length && list[list.length - 1].time === nextCandle.time) {
              list[list.length - 1] = nextCandle;
            } else {
              list.push(nextCandle);
              if (list.length > 500) list.shift();
            }
            const vwapUpdate = vwapEngineRef.current.update(nextCandle);
            if (vwapUpdate.gapDetected) {
              setVwapStatus('unverified');
            } else if (ind.vwap) {
              const st = vwapEngineRef.current.getState();
              setVwapMethod(st.method);
              setVwapStatus(st.verified ? 'verified' : 'unverified');
            }
            setCandlesRev((r) => r + 1);
            setLivePrice(bar.close);
            onLastPriceRef.current?.(symbol, bar.close, msg.E);
          } catch {
            // Ignore
          }
        };
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'No se pudieron cargar las velas');
        if (ind.vwap) setVwapStatus('unverified');
        setLoading(false);
        reconnect();
      }
    }

    loadCandles();
    return () => {
      active = false;
      clearInterval(watchdog);
      clearTimeout(retry);
      ws?.close();
    };
  }, [symbol, interval, reloadNonce, visible, ind.vwap, vwapRetryNonce]);

  // 3. Sincronizar indicadores (Volumen, EMA, SMA, VWAP de sesión UTC)
  useEffect(() => {
    const pal = paletteRef.current;
    const candles = candlesRef.current;
    if (!pal) return;

    if (volSeriesRef.current) {
      volSeriesRef.current.setData(
        ind.volume
          ? candles.map((c) => ({
              time: c.time as UTCTimestamp,
              value: Number.isFinite(c.volume) && c.volume >= 0 ? c.volume : 0,
              color: (c.close >= c.open ? pal.ok : pal.bad).replace('rgb(', 'rgba(').replace(')', ',0.42)'),
            }))
          : []
      );
    }
    if (emaSeriesRef.current) {
      emaSeriesRef.current.setData(
        ind.ema ? computeEMA(candles, ind.emaPeriod).map((p) => ({ time: p.time as UTCTimestamp, value: p.value })) : []
      );
    }
    if (smaSeriesRef.current) {
      smaSeriesRef.current.setData(
        ind.sma ? computeSMA(candles, ind.smaPeriod).map((p) => ({ time: p.time as UTCTimestamp, value: p.value })) : []
      );
    }
    if (emaFastSeriesRef.current && emaSlowSeriesRef.current) {
      if (ind.emaCross) {
        const cross = computeEmaCross(candles, 7, 25);
        emaFastSeriesRef.current.setData(cross.fast.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
        emaSlowSeriesRef.current.setData(cross.slow.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
        markersRef.current?.setMarkers(
          cross.crosses.slice(-40).map((sig) => ({
            time: sig.time as UTCTimestamp,
            position: sig.direction === 'bull' ? 'belowBar' : 'aboveBar',
            color: sig.direction === 'bull' ? pal.ok : pal.bad,
            shape: sig.direction === 'bull' ? 'arrowUp' : 'arrowDown',
            text: sig.direction === 'bull' ? '7/25' : '7/25',
          }))
        );
      } else {
        emaFastSeriesRef.current.setData([]);
        emaSlowSeriesRef.current.setData([]);
        markersRef.current?.setMarkers([]);
      }
    }
    if (bollUpperSeriesRef.current && bollMidSeriesRef.current && bollLowerSeriesRef.current) {
      if (ind.boll) {
        const bb = computeBollingerBands(candles, ind.bollPeriod, ind.bollStd);
        bollUpperSeriesRef.current.setData(bb.upper.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
        bollMidSeriesRef.current.setData(bb.middle.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
        bollLowerSeriesRef.current.setData(bb.lower.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
      } else {
        bollUpperSeriesRef.current.setData([]);
        bollMidSeriesRef.current.setData([]);
        bollLowerSeriesRef.current.setData([]);
      }
    }
    if (vwapSeriesRef.current) {
      const firstVisualTime = candles.length ? candles[0].time : undefined;
      const barSeconds = INTERVAL_SECONDS[interval] ?? 900;
      const vState = vwapEngineRef.current.getState();
      vwapSeriesRef.current.setData(
        ind.vwap && barSeconds <= INTRADAY_VWAP_MAX_SEC && vState.verified
          ? vwapEngineRef.current.getSeries(firstVisualTime).map((p) => ({ time: p.time as UTCTimestamp, value: p.value }))
          : []
      );
    }
    if (candles.length > 0) {
      let min = Infinity;
      let max = -Infinity;
      const tail = candles.slice(-120);
      for (const c of tail) {
        if (c.low < min) min = c.low;
        if (c.high > max) max = c.high;
      }
      if (Number.isFinite(min) && Number.isFinite(max)) setCandleBounds({ min, max });
    }
  }, [ind.volume, ind.ema, ind.emaPeriod, ind.sma, ind.smaPeriod, ind.emaCross, ind.boll, ind.bollPeriod, ind.bollStd, ind.vwap, interval, candlesRev, themeTick, vwapStatus]);

  const filteredPriceLines = useMemo(
    () => priceLines.filter((spec) => Number.isFinite(spec.price) && spec.price > 0 && levelGroups[inferGroup(spec)]),
    [priceLines, levelGroups],
  );

  // Cada orden conserva su precio. Solo se desplazan las etiquetas cuando se solapan.
  useEffect(() => {
    const series = seriesRef.current;
    const pal = paletteRef.current;
    if (!series || !pal) return;

    for (const ln of lineRefs.current) {
      try {
        series.removePriceLine(ln);
      } catch {
        // Ignore
      }
    }
    lineRefs.current = [];

    if (!ind.showLevels) return;

    for (const spec of filteredPriceLines) {
      const lineColor = pal[spec.role];
      const line = series.createPriceLine({
        price: spec.price,
        color: lineColor,
        lineWidth: spec.lineWidth ?? 1,
        lineStyle: spec.basis !== 'confirmed' ? LineStyle.Dotted : spec.dashed ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
        title: '',
      });
      lineRefs.current.push(line);
    }
    const chart = chartRef.current;
    const labels = labelsRef.current;
    if (!chart || !labels || !filteredPriceLines.length) return;
    // Lightweight Charts avisa de los cambios de escala, zoom y tamaño sin sondear el DOM.
    const primitive = {
      updateAllViews() {
        const height = chart.panes()[0]?.getHeight() ?? 0;
        labels.style.setProperty('--exit-width', `${Math.max(0, chart.timeScale().width()-16)}px`);
        const visible: { element: HTMLElement; y: number; priority: number }[] = [];
        filteredPriceLines.forEach((level, index) => {
          const element = labels.children[index] as HTMLElement | undefined;
          if (!element) return;
          const y = series.priceToCoordinate(level.price);
          if (y !== null && y >= 0 && y <= height) {
            visible.push({ element, y, priority: level.panel ? 0 : level.basis === 'confirmed' ? 1 : 2 });
          } else element.hidden = true;
        });
        const step = 23;
        visible.sort((a, b) => a.priority - b.priority);
        const capacity = Math.floor(height / step);
        for (const { element } of visible.slice(capacity)) element.hidden = true;
        const slots = visible.slice(0, capacity).sort((a, b) => a.y - b.y);
        let next = 1;
        slots.forEach(({ element, y }, index) => {
          const top = Math.min(height - (slots.length - index) * step, Math.max(next, Math.round(y) - 10));
          element.style.transform = `translateY(${top}px)`;
          element.style.setProperty('--offset', `${Math.round(y - top - 10)}px`);
          element.hidden = false;
          next = top + step;
        });
      },
    };
    series.attachPrimitive(primitive);
    primitive.updateAllViews();
    return () => {
      if (seriesRef.current === series) series.detachPrimitive(primitive);
    };
  }, [filteredPriceLines, symbol, interval, themeTick, ind.showLevels]);

  const priceDivergencePct = useMemo(() => {
    if (!livePrice || !headerPrice || livePrice <= 0 || headerPrice <= 0) return null;
    const pct = (Math.abs(livePrice - headerPrice) / headerPrice) * 100;
    return pct >= 0.15 ? pct : null;
  }, [livePrice, headerPrice]);

  const formattedLive = useMemo(
    () => (livePrice !== null ? formatPrice(livePrice, { tickSize: chartTickSize, mode: localeMode }) : null),
    [livePrice, chartTickSize, localeMode]
  );

  const fitOperationalRange = () => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.priceScale('right').applyOptions({ autoScale: true });
    chart.timeScale().fitContent();
    if (candleBounds && ind.showLevels && filteredPriceLines.length) {
      const prices = filteredPriceLines.map(level => level.price);
      const min = Math.min(candleBounds.min, ...prices);
      const max = Math.max(candleBounds.max, ...prices);
      const pad = (max - min) * 0.08;
      if (pad > 0) chart.priceScale('right').setVisibleRange({ from: min - pad, to: max + pad });
    }
  };

  const centerLivePrice = () => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.priceScale('right').applyOptions({ autoScale: true });
    chart.timeScale().scrollToRealTime();
  };

  const wrapperClass = maximized
    ? 'fixed inset-3 z-[420] console-panel flex flex-col overflow-hidden bg-paper-2'
    : fillContainer
      ? 'flex flex-col h-full min-h-0 overflow-hidden bg-paper-2'
      : 'console-panel overflow-hidden';

  return (
    <div className={`${wrapperClass} chart-frame`}>
      {/* Toolbar compacta de 1 sola fila (estilo Binance / Finandy) */}
      <div ref={controlsRef} className="chart-controls relative px-2 border-b border-rule bg-paper-2 flex items-center justify-between gap-1 shrink-0 text-xs">
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Temporalidades */}
          <div className="flex items-center gap-0.5 bg-paper-3 p-0.5 rounded-pill border border-rule" role="group" aria-label="Temporalidad">
            {INTERVALS.filter(tf => ['1m','5m','15m','1h','4h','1d'].includes(tf)).map((tf) => (
              <button
                key={tf}
                aria-pressed={interval === tf}
                type="button"
                onClick={() => setInterval(tf)}
                className={`px-1.5 py-0.5 rounded-chip text-[11px] measured cursor-pointer border ${
                  interval === tf
                    ? 'bg-cool-soft border-cool text-cool'
                    : 'border-transparent text-muted hover:text-ink'
                }`}
              >
                {tf}
              </button>
            ))}
            <label className="interval-picker">
              <span aria-hidden="true">Más</span>
              <select aria-label="Todas las temporalidades" value={interval}
                onChange={event => setInterval(event.target.value as typeof interval)}>
                {INTERVALS.map(tf => <option key={tf}>{tf}</option>)}
              </select>
            </label>
          </div>

          <span className="h-3.5 w-px bg-rule shrink-0" aria-hidden="true" />

          {/* Indicadores */}
          <button type="button" className="chart-trigger" aria-expanded={menu === 'indicators'} aria-label="Indicadores"
            onClick={() => setMenu(menu === 'indicators' ? null : 'indicators')}>
            <Layers size={14} /><span>Indicadores</span>
          </button>
          {menu === 'indicators' && <div className="chart-flyout chart-indicators" role="group" aria-label="Indicadores del gráfico">
            <button
              type="button"
              aria-pressed={ind.volume}
              onClick={() => updateInd({ volume: !ind.volume })}
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer ${ind.volume ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'}`}
            >
              Vol
            </button>
            <button
              type="button"
              aria-pressed={ind.ema}
              onClick={() => updateInd({ ema: !ind.ema })}
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer ${ind.ema ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'}`}
            >
              EMA {ind.emaPeriod}
            </button>
            {ind.ema && (
              <select
                aria-label="Período EMA"
                value={ind.emaPeriod}
                onChange={(e) => updateInd({ emaPeriod: Number(e.target.value) })}
                className="bg-paper-2 border border-rule rounded-chip px-1 py-0 text-[10px] measured"
              >
                {[9, 20, 50, 100, 200].map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            )}
            <button
              type="button"
              aria-pressed={ind.sma}
              onClick={() => updateInd({ sma: !ind.sma })}
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer ${ind.sma ? 'bg-accent-soft text-accent' : 'text-muted hover:text-ink'}`}
            >
              SMA {ind.smaPeriod}
            </button>
            {ind.sma && (
              <select
                aria-label="Período SMA"
                value={ind.smaPeriod}
                onChange={(e) => updateInd({ smaPeriod: Number(e.target.value) })}
                className="bg-paper-2 border border-rule rounded-chip px-1 py-0 text-[10px] measured"
              >
                {[20, 50, 100, 200].map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            )}
            <button
              type="button"
              aria-pressed={ind.emaCross}
              onClick={() => updateInd({ emaCross: !ind.emaCross })}
              title="EMA Cross 7 (ámbar) y 25 (violeta) con señales de cruce"
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer whitespace-nowrap ${
                ind.emaCross ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
              }`}
            >
              EMA 7/25
            </button>
            <button
              type="button"
              aria-pressed={ind.boll}
              onClick={() => updateInd({ boll: !ind.boll })}
              title={`Bandas de Bollinger (${ind.bollPeriod}, σ=${ind.bollStd})`}
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer whitespace-nowrap ${
                ind.boll ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
              }`}
            >
              BB {ind.bollPeriod},{ind.bollStd}
            </button>
            {ind.boll && (
              <select
                aria-label="Desviación estándar Bollinger"
                value={ind.bollStd}
                onChange={(e) => updateInd({ bollStd: Number(e.target.value) })}
                className="bg-paper-2 border border-rule rounded-chip px-1 py-0 text-[10px] measured"
                title="Desviación estándar de Bollinger"
              >
                {[1.5, 2, 2.5, 3, 3.5].map((s) => <option key={s} value={s}>σ{s}</option>)}
              </select>
            )}
            <button
              type="button"
              aria-pressed={ind.vwap}
              onClick={() => updateInd({ vwap: !ind.vwap })}
              title={
                ind.vwap
                  ? vwapStatus === 'verified'
                    ? `VWAP de sesión UTC completo (${vwapMethod === 'quote_volume' ? 'quoteVolume/baseVolume' : 'HLC/3 ponderado'})`
                    : vwapStatus === 'syncing'
                      ? 'Sincronizando historial desde 00:00 UTC…'
                      : 'Historial desde 00:00 UTC incompleto; indicador sin verificar'
                  : 'Activar VWAP de sesión UTC (desde 00:00 UTC)'
              }
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer ${
                ind.vwap
                  ? vwapStatus === 'unverified'
                    ? 'bg-accent-soft text-accent'
                    : 'bg-cool-soft text-cool'
                  : 'text-muted hover:text-ink'
              }`}
            >
              {ind.vwap
                ? vwapStatus === 'syncing'
                  ? 'VWAP sincronizando'
                  : vwapStatus === 'unverified'
                    ? 'VWAP sin verificar'
                    : 'VWAP UTC'
                : 'VWAP'}
            </button>
            {ind.vwap && vwapStatus === 'unverified' && (
              <button
                type="button"
                onClick={() => setVwapRetryNonce((n) => n + 1)}
                className="px-1.5 py-0.5 rounded-chip text-accent hover:text-ink cursor-pointer underline"
                title="Reintentar sincronización del VWAP desde 00:00 UTC"
              >
                Reintentar
              </button>
            )}
          </div>}

          {pickedFlash !== null && (
            <span className="chip chip-accent absolute top-full left-1/2 z-20 pointer-events-none">
              <Crosshair size={11} aria-hidden="true" />
              Nivel: <span className="measured">{formatPrice(pickedFlash, { tickSize: chartTickSize, mode: localeMode })}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`chart-stream text-[11px] px-1.5 py-0.5 rounded-chip border ${
              stream === 'En vivo'
                ? 'border-rule bg-paper-3 text-cool'
                : 'border-accent bg-accent-soft text-accent'
            }`}
            title={formattedLive ? `Última vela: $${formattedLive}${markPrice ? ` · Mark: ${markPrice}` : ''}` : undefined}
          >
            {stream==='En vivo' && remaining ? remaining : stream}
          </span>

          <div>
            <button
              type="button"
              onClick={() => setMenu(menu === 'levels' ? null : 'levels')}
              aria-expanded={menu === 'levels'}
              aria-label="Filtrar grupos de niveles"
              title="Mostrar u ocultar grupos de niveles"
              className="chart-trigger"
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>Niveles</span> {filteredPriceLines.length}
            </button>
            {menu === 'levels' && (
              <div className="chart-flyout chart-groups">
                <p className="text-[10px] text-muted pb-1 border-b border-rule">Grupos de niveles</p>
                {(Object.keys(GROUP_LABELS) as PriceLineGroup[]).map((g) => (
                  <label key={g} className="flex items-center gap-2 text-ink-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={levelGroups[g]}
                      onChange={() => toggleLevelGroup(g)}
                    />
                    <span>{GROUP_LABELS[g]}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => updateInd({ showLevels: !ind.showLevels })}
            aria-pressed={ind.showLevels}
            className={`p-1 rounded-pill border cursor-pointer ${
              ind.showLevels
                ? 'border-cool bg-cool-soft text-cool'
                : 'border-rule bg-paper-3 text-muted hover:text-ink'
            }`}
            title={ind.showLevels ? 'Ocultar líneas de niveles' : 'Mostrar líneas de niveles'}
            aria-label={ind.showLevels ? 'Ocultar líneas de niveles' : 'Mostrar líneas de niveles'}
          >
            {ind.showLevels ? <Eye size={13} aria-hidden="true" /> : <EyeOff size={13} aria-hidden="true" />}
          </button>

          <button
            type="button"
            onClick={centerLivePrice}
            className="p-1 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title="Centrar precio actual"
            aria-label="Centrar precio actual"
          >
            <Crosshair size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={fitOperationalRange}
            className="p-1 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title="Ajustar rango a velas y niveles operativos"
            aria-label="Restablecer zoom"
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="p-1 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title="Recargar velas"
            aria-label="Recargar velas"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setMaximized((m) => !m)}
            className="p-1 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title={maximized ? 'Restaurar gráfico' : 'Maximizar gráfico'}
            aria-label={maximized ? 'Restaurar gráfico' : 'Maximizar gráfico'}
          >
            {maximized ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
          </button>
        </div>
      </div>

      {/* Canvas + barra vertical de dibujo */}
      <div
        className={`relative flex w-full min-w-0 bg-paper-3 ${fillContainer || maximized ? 'flex-1 min-h-[170px]' : ''}`}
        style={fillContainer || maximized ? undefined : { height: '380px' }}
      >
        <ChartDrawingToolbar
          activeTool={activeTool}
          onSelectTool={tool=>{
            setActiveTool(activeTool===tool?'cursor':tool);
            setSelectedDrawingId(null);
            if (tool!=='cursor') setTools(prev=>({...prev,hidden:false}));
          }}
          {...tools}
          toggle={key=>{
            setTools(prev=>({...prev,[key]:!prev[key]}));
            if (key!=='magnet') { setSelectedDrawingId(null); setActiveTool('cursor'); }
          }}
          undo={!tools.locked && !tools.hidden && past.length ? ()=>travel(true) : undefined}
          redo={!tools.locked && !tools.hidden && future.length ? ()=>travel(false) : undefined}
          selectedId={selected?.locked || tools.locked ? null : selectedDrawingId}
          drawingCount={drawings.length}
          onDeleteSelected={() => {
            if (!selectedDrawingId) return;
            updateDrawings(drawings.filter((d) => d.id !== selectedDrawingId));
            setSelectedDrawingId(null);
          }}
          onClearAll={() => {
            if (tools.locked || tools.hidden || !window.confirm('¿Borrar todos los dibujos desbloqueados de este par?')) return;
            updateDrawings(drawings.filter(d=>d.locked));
            setSelectedDrawingId(null);
          }}
        />

        <div className="relative flex-1 min-w-0 h-full">
          <div ref={containerRef} className="w-full h-full" />
          {ohlc && !selected && activeTool==='cursor' && <div className="drawing-ohlc">
            {ohlc.map((v,i)=><span key={i}>{'OHLC'[i]} <b className="measured">{formatPrice(v,{tickSize:chartTickSize,mode:localeMode})}</b></span>)}
          </div>}
          {selected && !tools.locked && !tools.hidden && activeTool==='cursor' && (
            <DrawingEditor key={selected.id} drawing={selected} wallet={wallet} tickSize={chartTickSize} symbol={symbol}
              editRef={editDrawing}
              onSave={drawing=>updateDrawings(drawings.map(item=>item.id===drawing.id?drawing:item))}
              onClose={()=>setSelectedDrawingId(null)}
              onCopy={copy=>{updateDrawings([...drawings,copy]);setSelectedDrawingId(copy.id);}}
              onDelete={()=>{updateDrawings(drawings.filter(item=>item.id!==selected.id));setSelectedDrawingId(null);}}
              onPrepare={onPrepare ? (drawing,risk)=>{
                setMaximized(false);
                setSelectedDrawingId(null);
                onPrepare(drawing,risk);
              } : undefined}
            />
          )}
          {ind.showLevels && (
            <div ref={labelsRef} className="price-tags" data-editable={activeTool==='cursor'} aria-label="Niveles operativos">
              {filteredPriceLines.map((level, index) => {
                const price = formatPrice(level.price, { tickSize: chartTickSize, mode: localeMode });
                const panel = level.panel;
                const exit = chartTickSize && activeTool==='cursor' ? level.exit : undefined;
                return (
                  <button key={exit ? `${exit.role}-${exit.order_id}` : index} type="button" hidden className={ROLE_CHIP[level.role]}
                    data-basis={level.basis} data-tone={level.role} disabled={!panel || !onInspect}
                    data-exit={exit?.role}
                    title={`${level.title} @ ${price}${exit?' — Arrastra para mover · Clic para editar':panel?' — Ver detalle':''}`}
                    onPointerDown={e=>startExitDrag(e,exit)}
                    onPointerMove={moveExit}
                    onPointerCancel={cancelExitDrag}
                    onLostPointerCapture={cancelExitDrag}
                    onPointerUp={e=>{
                      const drag=exitDrag.current;
                      if (!drag || e.pointerId!==drag.pointer) return;
                      if (drag.price && drag.price!==Number(drag.level.previous)) openExit(drag.level,drag.price);
                      cancelExitDrag();
                    }}
                    onClick={() => {
                      if (movedExit.current) { movedExit.current=false; return; }
                      if (exit) { openExit(exit,level.price); return; }
                      if (level.manualEntry && onManual) { onManual(); return; }
                      if (!panel) return;
                      setMaximized(false);
                      onInspect?.(panel);
                    }}>
                    {exit && <GripVertical size={13} aria-hidden="true"/>}
                    <span>{level.title}</span>
                    {level.pnl != null && <span className={`measured ${level.pnl < 0 ? 'text-bad' : level.pnl > 0 ? 'text-ok' : 'text-ink'}`}>
                      {formatPnL(level.pnl, { digits: 2, mode: localeMode, unit: 'USDT' })}
                    </span>}
                    {level.manualEntry && <span className="text-cool">TP / SL</span>}
                    <span className="measured">{price}</span>
                  </button>
                );
              })}
            </div>
          )}
          {exitGhost && <div className="exit-ghost" style={{top:exitGhost.y}}>
            <span>{exitGhost.label} → {formatPrice(exitGhost.price,{tickSize:chartTickSize,mode:localeMode})} · Bruto {formatPnL(exitGhost.pnl,{unit:'USDT',mode:localeMode,digits:3})}</span>
          </div>}
          {exitReview && chartTickSize && <ChartExitReview level={exitReview.level} proposed={exitReview.price} tick={chartTickSize}
            current={filteredPriceLines.some(({exit})=>exit && !('manual' in exit) && exit.context===exitReview.level.context &&
              exit.order_id===exitReview.level.order_id && exit.role===exitReview.level.role &&
              exit.direction===exitReview.level.direction && exit.previous===exitReview.level.previous &&
              exit.entry===exitReview.level.entry && exit.quantity===exitReview.level.quantity && exit.dry_run===exitReview.level.dry_run)}
            close={()=>setExitReview(null)} refresh={()=>onExitRefresh?.()}/>}

          <ChartDrawingOverlay
            key={interval}
            onEdit={()=>editDrawing.current?.()}
            wallet={wallet}
            riskPct={riskPct}
            magnet={tools.magnet}
            locked={tools.locked}
            chartRef={chartRef}
            seriesRef={seriesRef}
            candlesRef={candlesRef}
            containerRef={containerRef}
            interval={interval}
            tickSize={chartTickSize}
            localeMode={localeMode}
            activeTool={activeTool}
            onToolChange={setActiveTool}
            drawings={tools.hidden ? [] : drawings}
            onDrawingsChange={updateDrawings}
            selectedId={selectedDrawingId}
            onSelectDrawing={setSelectedDrawingId}
            redrawSignal={candlesRev + themeTick}
          />

          {/* Aviso honesto cuando el flujo de velas está desconectado o difiere de cabecera */}
          {!loading && !error && (stream !== 'En vivo' || priceDivergencePct !== null) && (
            <div className="absolute top-2 left-2 z-10 flex flex-wrap items-center gap-1.5 pointer-events-none text-[10px]">
              {stream !== 'En vivo' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-chip border border-accent bg-paper-2/95 text-accent">
                  <AlertTriangle size={11} aria-hidden="true" />
                  Velas: {stream} (sin tiempo real)
                </span>
              )}
              {priceDivergencePct !== null && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-chip border border-rule-2 bg-paper-2/95 text-ink-2 measured">
                  <Layers size={11} aria-hidden="true" />
                  Velas {formattedLive} vs Cabecera {formatPrice(headerPrice, { mode: localeMode })} ({headerPriceAge != null ? `${headerPriceAge}s` : '—'})
                </span>
              )}
            </div>
          )}

          {loading && (
            <div className="absolute inset-0 bg-paper-3/90 flex items-center justify-center gap-2 text-xs text-muted z-20">
              <Loader2 size={15} className="animate-spin text-cool" aria-hidden="true" />
              <span>Cargando velas de {symbol}…</span>
            </div>
          )}

          {error && !loading && (
            <div className="absolute inset-0 bg-paper-3/95 flex flex-col items-center justify-center gap-3 p-6 text-center z-20">
              <p className="text-xs text-bad max-w-sm">{error}</p>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="btn-quiet"
              >
                Reintentar
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Escalera compacta de niveles activos (una sola línea desplazable con indicador de fuera de rango) */}
      {filteredPriceLines.length > 0 && ind.showLevels && menu === 'levels' && (
        <div className="chart-flyout chart-level-list terminal-scroll">
          <span className="text-muted">
            Niveles de {symbol} ({confirmedLabel})
          </span>
          {filteredPriceLines.map((l, idx) => {
            const distPct =
              livePrice && livePrice > 0 ? ((l.price - livePrice) / livePrice) * 100 : null;
            const outOfRange = candleBounds
              ? l.price > candleBounds.max
                ? '▲'
                : l.price < candleBounds.min
                  ? '▼'
                  : null
              : null;
            return (
              <button type="button" disabled={!l.panel}
                onClick={() => {
                  if (!l.panel) return;
                  setMenu(null);
                  setMaximized(false);
                  onInspect?.(l.panel);
                }}
                key={`${l.basis}-${l.title}-${idx}`}
                data-basis={l.basis}
                className={`chip shrink-0 ${ROLE_CHIP[l.role]} ${l.basis === 'confirmed' ? '' : 'border-dashed'}`}
                title={outOfRange ? 'Nivel fuera del rango reciente de velas' : undefined}
              >
                {outOfRange && <span className="text-accent" aria-label="Fuera de rango visible">{outOfRange}</span>}
                <span>{l.title}</span>
                <span className="measured text-ink">
                  {formatPrice(l.price, { tickSize: chartTickSize, mode: localeMode })}
                </span>
                {distPct !== null && (
                  <span className="measured">
                    ({formatPercentage(distPct, { digits: 2, signed: true, mode: localeMode })})
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
