'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { IChartApi, ISeriesApi, UTCTimestamp } from 'lightweight-charts';
import {
  MousePointer2,
  Ruler,
  Minus,
  TrendingUp,
  Square,
  SlidersHorizontal,
  Trash2,
  Eraser,
} from 'lucide-react';
import { formatPercentage, formatPrice, type NumberLocaleMode } from '@/app/lib/financialFormatters';
import { INTERVAL_SECONDS, type OhlcCandle } from '@/app/lib/chartIndicators';

export type DrawingTool =
  | 'cursor'
  | 'ruler'
  | 'hline'
  | 'trendline'
  | 'rect'
  | 'fib';

export interface DrawingPoint {
  time: number; // UNIX epoch seconds
  price: number;
}

export type ChartDrawing =
  | {
      id: string;
      kind: 'hline';
      price: number;
      color?: string;
    }
  | {
      id: string;
      kind: 'trendline';
      p1: DrawingPoint;
      p2: DrawingPoint;
      color?: string;
    }
  | {
      id: string;
      kind: 'rect';
      p1: DrawingPoint;
      p2: DrawingPoint;
      color?: string;
    }
  | {
      id: string;
      kind: 'fib';
      p1: DrawingPoint;
      p2: DrawingPoint;
      color?: string;
    };

type DragHandle = 'p1' | 'p2' | 'hline' | 'body';

interface DragState {
  id: string;
  handle: DragHandle;
  originPoint: DrawingPoint;
  originDrawing: ChartDrawing;
}

const FIB_LEVELS = [
  { ratio: 0, color: 'var(--color-muted)' },
  { ratio: 0.236, color: 'var(--color-bad)' },
  { ratio: 0.382, color: 'var(--color-accent)' },
  { ratio: 0.5, color: 'var(--color-ok)' },
  { ratio: 0.618, color: 'var(--color-cool)' },
  { ratio: 0.786, color: 'var(--color-accent)' },
  { ratio: 1, color: 'var(--color-muted)' },
];

const STORAGE_KEY = 'regrow.terminal.drawings.v1';

function readAllDrawings(): Record<string, ChartDrawing[]> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, ChartDrawing[]>) : {};
  } catch {
    return {};
  }
}

export function loadSymbolDrawings(symbol: string): ChartDrawing[] {
  const all = readAllDrawings();
  const list = all[symbol];
  if (!Array.isArray(list)) return [];
  return list.filter(
    (d): d is ChartDrawing =>
      !!d && (d.kind === 'hline' || d.kind === 'trendline' || d.kind === 'rect' || d.kind === 'fib')
  );
}

export function saveSymbolDrawings(symbol: string, drawings: ChartDrawing[]) {
  if (typeof window === 'undefined') return;
  try {
    const all = readAllDrawings();
    if (drawings.length === 0) {
      delete all[symbol];
    } else {
      all[symbol] = drawings;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage quota errors
  }
}

function formatDuration(seconds: number): string {
  const abs = Math.max(0, Math.round(Math.abs(seconds)));
  if (abs < 60) return `${abs}s`;
  const days = Math.floor(abs / 86400);
  const hours = Math.floor((abs % 86400) / 3600);
  const mins = Math.floor((abs % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

interface ChartDrawingToolbarProps {
  activeTool: DrawingTool;
  onSelectTool: (tool: DrawingTool) => void;
  selectedId: string | null;
  drawingCount: number;
  onDeleteSelected: () => void;
  onClearAll: () => void;
}

const TOOLS: { id: DrawingTool; label: string; hint: string; icon: typeof MousePointer2 }[] = [
  { id: 'cursor', label: 'Cursor', hint: 'Modo normal / editar dibujos (Esc)', icon: MousePointer2 },
  { id: 'ruler', label: 'Regla', hint: 'Medir Δ precio, %, velas y tiempo', icon: Ruler },
  { id: 'hline', label: 'Línea H', hint: 'Línea horizontal de nivel', icon: Minus },
  { id: 'trendline', label: 'Tendencia', hint: 'Línea de tendencia (2 puntos)', icon: TrendingUp },
  { id: 'rect', label: 'Rectángulo', hint: 'Zona / rango (2 puntos)', icon: Square },
  { id: 'fib', label: 'Fibonacci', hint: 'Retroceso de Fibonacci (2 puntos)', icon: SlidersHorizontal },
];

export function ChartDrawingToolbar({
  activeTool,
  onSelectTool,
  selectedId,
  drawingCount,
  onDeleteSelected,
  onClearAll,
}: ChartDrawingToolbarProps) {
  return (
    <div
      className="flex flex-col items-center gap-1 py-1.5 px-1 border-r border-rule bg-paper-2 shrink-0 select-none z-20 overflow-y-auto"
      role="toolbar"
      aria-label="Herramientas de dibujo del gráfico"
      aria-orientation="vertical"
    >
      {TOOLS.map((tool) => {
        const Icon = tool.icon;
        const active = activeTool === tool.id;
        return (
          <button
            key={tool.id}
            type="button"
            aria-pressed={active}
            aria-label={tool.label}
            title={`${tool.label} — ${tool.hint}`}
            onClick={() => onSelectTool(tool.id)}
            className={`w-7 h-7 flex items-center justify-center rounded-chip border transition-colors cursor-pointer shrink-0 ${
              active
                ? 'bg-cool-soft border-cool text-cool'
                : 'border-transparent text-muted hover:text-ink hover:bg-paper-3'
            }`}
          >
            <Icon size={14} aria-hidden="true" />
          </button>
        );
      })}

      <div className="w-4 h-px bg-rule my-0.5 shrink-0" aria-hidden="true" />

      <button
        type="button"
        disabled={!selectedId}
        aria-label="Eliminar dibujo seleccionado"
        title="Eliminar dibujo seleccionado (Supr)"
        onClick={onDeleteSelected}
        className="w-7 h-7 flex items-center justify-center rounded-chip border border-transparent text-muted hover:text-bad hover:bg-bad-soft/50 disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors shrink-0"
      >
        <Trash2 size={13} aria-hidden="true" />
      </button>

      <button
        type="button"
        disabled={drawingCount === 0}
        aria-label="Limpiar todos los dibujos"
        title={`Limpiar dibujos (${drawingCount})`}
        onClick={onClearAll}
        className="relative w-7 h-7 flex items-center justify-center rounded-chip border border-transparent text-muted hover:text-bad hover:bg-bad-soft/50 disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors shrink-0"
      >
        <Eraser size={13} aria-hidden="true" />
        {drawingCount > 0 && (
          <span className="measured absolute -top-0.5 -right-0.5 min-w-[13px] h-[13px] px-0.5 rounded-full bg-paper-3 border border-rule text-[8px] leading-[11px] text-ink-2 text-center">
            {drawingCount}
          </span>
        )}
      </button>
    </div>
  );
}

interface ChartDrawingOverlayProps {
  chartRef: React.RefObject<IChartApi | null>;
  seriesRef: React.RefObject<ISeriesApi<'Candlestick'> | null>;
  candlesRef: React.RefObject<OhlcCandle[]>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  interval: string;
  tickSize: string | null;
  localeMode: NumberLocaleMode;
  activeTool: DrawingTool;
  onToolChange: (tool: DrawingTool) => void;
  drawings: ChartDrawing[];
  onDrawingsChange: (next: ChartDrawing[]) => void;
  selectedId: string | null;
  onSelectDrawing: (id: string | null) => void;
  redrawSignal: number;
}

export function ChartDrawingOverlay({
  chartRef,
  seriesRef,
  candlesRef,
  containerRef,
  interval,
  tickSize,
  localeMode,
  activeTool,
  onToolChange,
  drawings,
  onDrawingsChange,
  selectedId,
  onSelectDrawing,
  redrawSignal,
}: ChartDrawingOverlayProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [, setTick] = useState(0);

  const [draftStart, setDraftStart] = useState<DrawingPoint | null>(null);
  const [hoverPoint, setHoverPoint] = useState<DrawingPoint | null>(null);
  const [rulerPoints, setRulerPoints] = useState<{ p1: DrawingPoint; p2: DrawingPoint } | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const drawingsRef = useRef(drawings);

  useEffect(() => {
    drawingsRef.current = drawings;
  }, [drawings]);

  const barSeconds = INTERVAL_SECONDS[interval] ?? 900;

  const scheduleRedraw = useCallback(() => {
    setTick((t) => (t + 1) % 1_000_000);
  }, []);

  useEffect(() => {
    setDraftStart(null);
    setHoverPoint(null);
    if (activeTool !== 'ruler') {
      setRulerPoints(null);
    }
    if (activeTool !== 'cursor') {
      onSelectDrawing(null);
    }
  }, [activeTool, onSelectDrawing]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (inInput) return;

      if (e.key === 'Escape') {
        if (dragState) {
          setDragState(null);
        } else if (draftStart) {
          setDraftStart(null);
        } else if (rulerPoints) {
          setRulerPoints(null);
        } else if (activeTool !== 'cursor') {
          onToolChange('cursor');
        } else if (selectedId) {
          onSelectDrawing(null);
        }
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        e.preventDefault();
        onDrawingsChange(drawings.filter((d) => d.id !== selectedId));
        onSelectDrawing(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTool, draftStart, dragState, drawings, onDrawingsChange, onSelectDrawing, onToolChange, rulerPoints, selectedId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = () => {
      setSize({ width: el.clientWidth, height: el.clientHeight });
    };
    updateSize();

    const ro = new ResizeObserver(updateSize);
    ro.observe(el);

    let raf = 0;
    const trigger = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        scheduleRedraw();
      });
    };

    const chart = chartRef.current;
    const timeScale = chart?.timeScale();
    if (timeScale) {
      timeScale.subscribeVisibleLogicalRangeChange(trigger);
      timeScale.subscribeSizeChange(trigger);
    }

    el.addEventListener('pointermove', trigger, { passive: true });
    el.addEventListener('wheel', trigger, { passive: true });
    el.addEventListener('pointerup', trigger, { passive: true });

    return () => {
      ro.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
      if (timeScale) {
        timeScale.unsubscribeVisibleLogicalRangeChange(trigger);
        timeScale.unsubscribeSizeChange(trigger);
      }
      el.removeEventListener('pointermove', trigger);
      el.removeEventListener('wheel', trigger);
      el.removeEventListener('pointerup', trigger);
    };
  }, [chartRef, containerRef, scheduleRedraw, redrawSignal]);

  const coordToPoint = useCallback(
    (clientX: number, clientY: number): DrawingPoint | null => {
      const el = svgRef.current;
      const chart = chartRef.current;
      const series = seriesRef.current;
      if (!el || !chart || !series) return null;

      const rect = el.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;

      const price = series.coordinateToPrice(y);
      if (price === null || !Number.isFinite(price)) return null;

      const ts = chart.timeScale();
      let time: number | null = null;
      const directTime = ts.coordinateToTime(x);
      if (typeof directTime === 'number' && Number.isFinite(directTime)) {
        time = directTime;
      } else {
        const logical = ts.coordinateToLogical(x);
        const candles = candlesRef.current;
        if (logical !== null && candles.length > 0) {
          const lastIdx = candles.length - 1;
          const deltaBars = logical - lastIdx;
          time = candles[lastIdx].time + Math.round(deltaBars) * barSeconds;
        }
      }

      if (time === null || !Number.isFinite(time)) return null;
      return { time, price };
    },
    [barSeconds, candlesRef, chartRef, seriesRef]
  );

  const pointToCoord = useCallback(
    (pt: DrawingPoint): { x: number; y: number } | null => {
      const chart = chartRef.current;
      const series = seriesRef.current;
      if (!chart || !series) return null;

      const y = series.priceToCoordinate(pt.price);
      if (y === null || !Number.isFinite(y)) return null;

      const ts = chart.timeScale();
      let x = ts.timeToCoordinate(pt.time as UTCTimestamp);
      if (x === null || !Number.isFinite(x)) {
        const candles = candlesRef.current;
        if (candles.length > 0) {
          const lastIdx = candles.length - 1;
          const lastCandleTime = candles[lastIdx].time;
          const deltaBars = (pt.time - lastCandleTime) / barSeconds;
          const logical = lastIdx + deltaBars;
          x = ts.logicalToCoordinate(logical as unknown as Parameters<typeof ts.logicalToCoordinate>[0]);
        }
      }
      if (x === null || !Number.isFinite(x)) return null;
      return { x, y };
    },
    [barSeconds, candlesRef, chartRef, seriesRef]
  );

  const priceToY = useCallback(
    (price: number): number | null => {
      const series = seriesRef.current;
      if (!series) return null;
      const y = series.priceToCoordinate(price);
      return y !== null && Number.isFinite(y) ? y : null;
    },
    [seriesRef]
  );

  // Global drag listeners for silky smooth editing of handles & shapes
  useEffect(() => {
    if (!dragState) return;
    const onMove = (e: PointerEvent) => {
      const pt = coordToPoint(e.clientX, e.clientY);
      if (!pt) return;
      const dTime = pt.time - dragState.originPoint.time;
      const dPrice = pt.price - dragState.originPoint.price;
      const orig = dragState.originDrawing;
      const next = drawingsRef.current.map((item) => {
        if (item.id !== dragState.id) return item;
        if (orig.kind === 'hline') {
          return { ...orig, price: Math.max(0, pt.price) };
        }
        if (orig.kind === 'trendline' || orig.kind === 'rect' || orig.kind === 'fib') {
          if (dragState.handle === 'p1') return { ...orig, p1: pt };
          if (dragState.handle === 'p2') return { ...orig, p2: pt };
          return {
            ...orig,
            p1: { time: orig.p1.time + dTime, price: orig.p1.price + dPrice },
            p2: { time: orig.p2.time + dTime, price: orig.p2.price + dPrice },
          };
        }
        return item;
      });
      onDrawingsChange(next);
    };
    const onUp = () => setDragState(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [coordToPoint, dragState, onDrawingsChange]);

  const startDrag = (e: React.PointerEvent, drawing: ChartDrawing, handle: DragHandle) => {
    if (activeTool !== 'cursor') return;
    e.stopPropagation();
    e.preventDefault();
    const pt = coordToPoint(e.clientX, e.clientY);
    if (!pt) return;
    onSelectDrawing(drawing.id);
    setDragState({
      id: drawing.id,
      handle,
      originPoint: pt,
      originDrawing: drawing,
    });
  };

  const priceScaleWidth = chartRef.current?.priceScale('right').width() ?? 0;
  const plotWidth = Math.max(0, size.width - priceScaleWidth);
  const plotHeight = Math.max(0, size.height - 24);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activeTool === 'cursor') return;
    const pt = coordToPoint(e.clientX, e.clientY);
    if (pt) setHoverPoint(pt);
  };

  const handlePointerLeave = () => {
    if (activeTool !== 'cursor') setHoverPoint(null);
  };

  const handleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (activeTool === 'cursor') return;
    e.stopPropagation();
    const pt = coordToPoint(e.clientX, e.clientY);
    if (!pt) return;

    if (activeTool === 'hline') {
      const next: ChartDrawing = { id: makeId('hl'), kind: 'hline', price: pt.price };
      onDrawingsChange([...drawings, next]);
      onSelectDrawing(next.id);
      onToolChange('cursor');
      return;
    }

    if (activeTool === 'trendline' || activeTool === 'rect' || activeTool === 'fib') {
      if (!draftStart) {
        setDraftStart(pt);
      } else {
        const next: ChartDrawing = {
          id: makeId(activeTool),
          kind: activeTool,
          p1: draftStart,
          p2: pt,
        };
        onDrawingsChange([...drawings, next]);
        setDraftStart(null);
        onSelectDrawing(next.id);
        onToolChange('cursor');
      }
      return;
    }

    if (activeTool === 'ruler') {
      if (!draftStart) {
        setRulerPoints(null);
        setDraftStart(pt);
      } else {
        setRulerPoints({ p1: draftStart, p2: pt });
        setDraftStart(null);
      }
    }
  };

  const fmtPrice = (p: number) => formatPrice(p, { tickSize, mode: localeMode });

  const renderRuler = (p1: DrawingPoint, p2: DrawingPoint) => {
    const c1 = pointToCoord(p1);
    const c2 = pointToCoord(p2);
    if (!c1 || !c2) return null;

    const deltaPrice = p2.price - p1.price;
    const deltaPct = p1.price !== 0 ? (deltaPrice / p1.price) * 100 : 0;
    const deltaSec = Math.abs(p2.time - p1.time);
    const bars = Math.round(deltaSec / barSeconds);
    const isUp = deltaPrice >= 0;

    const rx = Math.min(c1.x, c2.x);
    const ry = Math.min(c1.y, c2.y);
    const rw = Math.max(1, Math.abs(c2.x - c1.x));
    const rh = Math.max(1, Math.abs(c2.y - c1.y));

    const tone = isUp ? 'var(--color-ok)' : 'var(--color-bad)';
    const fill = isUp ? 'var(--color-ok-soft)' : 'var(--color-bad-soft)';

    const boxWidth = 152;
    const boxHeight = 46;
    const rawBoxX = (c1.x + c2.x) / 2 - boxWidth / 2;
    const boxX = Math.max(6, Math.min(plotWidth - boxWidth - 6, rawBoxX));
    const boxY = isUp
      ? Math.max(6, ry - boxHeight - 8)
      : Math.min(plotHeight - boxHeight - 6, ry + rh + 8);

    const deltaText = deltaPrice < 0 ? `-${fmtPrice(Math.abs(deltaPrice))}` : `+${fmtPrice(Math.abs(deltaPrice))}`;
    const pctText = formatPercentage(deltaPct, { digits: 2, signed: true, mode: localeMode });

    return (
      <g className="pointer-events-none">
        <rect x={rx} y={ry} width={rw} height={rh} fill={fill} fillOpacity={0.35} stroke={tone} strokeWidth={1} strokeDasharray="3 3" />
        <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke={tone} strokeWidth={1.5} />
        <circle cx={c1.x} cy={c1.y} r={3} fill={tone} />
        <circle cx={c2.x} cy={c2.y} r={3} fill={tone} />
        <foreignObject x={boxX} y={boxY} width={boxWidth} height={boxHeight}>
          <div className="w-full h-full rounded-chip border px-2 py-1 flex flex-col justify-center leading-tight" style={{ backgroundColor: 'var(--color-paper-2)', borderColor: tone }}>
            <div className="measured text-[10px] font-medium flex items-center justify-between gap-1" style={{ color: tone }}>
              <span className="truncate">{deltaText}</span>
              <span className="shrink-0">{pctText}</span>
            </div>
            <div className="measured text-[9px] text-muted flex items-center justify-between gap-1 mt-0.5">
              <span>{bars} {bars === 1 ? 'vela' : 'velas'}</span>
              <span>{formatDuration(deltaSec)}</span>
            </div>
          </div>
        </foreignObject>
      </g>
    );
  };

  const renderFib = (
    p1: DrawingPoint,
    p2: DrawingPoint,
    opts?: { drawing?: ChartDrawing; isSelected?: boolean; isPreview?: boolean }
  ) => {
    const c1 = pointToCoord(p1);
    const c2 = pointToCoord(p2);
    if (!c1 || !c2) return null;
    const xLeft = Math.min(c1.x, c2.x);
    const xRight = Math.max(c1.x, c2.x);
    const width = Math.max(40, xRight - xLeft);
    const range = p2.price - p1.price;
    const interactive = !opts?.isPreview && !isDrawingMode && opts?.drawing;

    return (
      <g key={opts?.drawing?.id ?? 'fib-preview'}>
        {/* Diagonal anchor line */}
        <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke="var(--color-muted)" strokeWidth={1} strokeDasharray="3 3" className="pointer-events-none" />
        {/* Invisible drag rect */}
        {interactive && (
          <rect
            x={xLeft}
            y={Math.min(c1.y, c2.y)}
            width={width}
            height={Math.max(10, Math.abs(c2.y - c1.y))}
            fill="transparent"
            className="pointer-events-all cursor-move"
            onPointerDown={(e) => startDrag(e, opts.drawing!, 'body')}
          />
        )}
        {FIB_LEVELS.map((lvl) => {
          const price = p2.price - range * lvl.ratio;
          const y = priceToY(price);
          if (y === null) return null;
          return (
            <g key={lvl.ratio} className="pointer-events-none">
              <line x1={xLeft} y1={y} x2={xLeft + width} y2={y} stroke={lvl.color} strokeWidth={lvl.ratio === 0 || lvl.ratio === 1 || lvl.ratio === 0.618 ? 1.25 : 0.9} opacity={opts?.isPreview ? 0.75 : 0.95} />
              <text x={xLeft + 4} y={y - 3} fontSize={9} fill={lvl.color} className="measured">
                {lvl.ratio.toFixed(3)} ({fmtPrice(price)})
              </text>
            </g>
          );
        })}
        {opts?.isSelected && interactive && (
          <>
            <circle cx={c1.x} cy={c1.y} r={5} fill="var(--color-paper-2)" stroke="var(--color-accent)" strokeWidth={1.75} className="pointer-events-all cursor-nwse-resize" onPointerDown={(e) => startDrag(e, opts.drawing!, 'p1')} />
            <circle cx={c2.x} cy={c2.y} r={5} fill="var(--color-paper-2)" stroke="var(--color-accent)" strokeWidth={1.75} className="pointer-events-all cursor-nwse-resize" onPointerDown={(e) => startDrag(e, opts.drawing!, 'p2')} />
          </>
        )}
      </g>
    );
  };

  if (size.width <= 0 || size.height <= 0) return null;

  const isDrawingMode = activeTool !== 'cursor';
  const activeRuler =
    activeTool === 'ruler' && draftStart && hoverPoint
      ? { p1: draftStart, p2: hoverPoint }
      : rulerPoints;

  return (
    <svg
      ref={svgRef}
      width={size.width}
      height={size.height}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={handleClick}
      className={`absolute inset-0 z-10 ${
        isDrawingMode ? 'pointer-events-auto cursor-crosshair' : 'pointer-events-none'
      }`}
      aria-label="Capa de dibujos del gráfico"
    >
      <defs>
        <clipPath id="regrow-chart-plot-clip">
          <rect x={0} y={0} width={plotWidth} height={plotHeight} />
        </clipPath>
      </defs>

      <g clipPath="url(#regrow-chart-plot-clip)">
        {drawings.map((d) => {
          const isSelected = d.id === selectedId;
          const stroke = d.color ? d.color : isSelected ? 'var(--color-accent)' : 'var(--color-cool)';

          if (d.kind === 'hline') {
            const y = priceToY(d.price);
            if (y === null) return null;
            const label = fmtPrice(d.price);
            return (
              <g key={d.id}>
                <line
                  x1={0}
                  y1={y}
                  x2={plotWidth}
                  y2={y}
                  stroke="transparent"
                  strokeWidth={10}
                  className={isDrawingMode ? 'pointer-events-none' : 'pointer-events-stroke cursor-ns-resize'}
                  onPointerDown={(e) => startDrag(e, d, 'hline')}
                />
                <line
                  x1={0}
                  y1={y}
                  x2={plotWidth}
                  y2={y}
                  stroke={stroke}
                  strokeWidth={isSelected ? 2 : 1.25}
                  strokeDasharray={isSelected ? '4 2' : undefined}
                  className="pointer-events-none"
                />
                <g className="pointer-events-none">
                  <rect x={Math.max(4, plotWidth - 78)} y={y - 16} width={72} height={14} rx={3} fill="var(--color-paper-2)" stroke={stroke} strokeWidth={0.75} />
                  <text x={Math.max(4, plotWidth - 78) + 36} y={y - 6} textAnchor="middle" fontSize={9} fill={stroke} className="measured">
                    {label}
                  </text>
                </g>
              </g>
            );
          }

          if (d.kind === 'trendline') {
            const c1 = pointToCoord(d.p1);
            const c2 = pointToCoord(d.p2);
            if (!c1 || !c2) return null;
            return (
              <g key={d.id}>
                <line
                  x1={c1.x}
                  y1={c1.y}
                  x2={c2.x}
                  y2={c2.y}
                  stroke="transparent"
                  strokeWidth={12}
                  className={isDrawingMode ? 'pointer-events-none' : 'pointer-events-stroke cursor-move'}
                  onPointerDown={(e) => startDrag(e, d, 'body')}
                />
                <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke={stroke} strokeWidth={isSelected ? 2.25 : 1.5} className="pointer-events-none" />
                {isSelected && !isDrawingMode && (
                  <>
                    <circle cx={c1.x} cy={c1.y} r={5} fill="var(--color-paper-2)" stroke={stroke} strokeWidth={1.75} className="pointer-events-all cursor-grab" onPointerDown={(e) => startDrag(e, d, 'p1')} />
                    <circle cx={c2.x} cy={c2.y} r={5} fill="var(--color-paper-2)" stroke={stroke} strokeWidth={1.75} className="pointer-events-all cursor-grab" onPointerDown={(e) => startDrag(e, d, 'p2')} />
                  </>
                )}
              </g>
            );
          }

          if (d.kind === 'rect') {
            const c1 = pointToCoord(d.p1);
            const c2 = pointToCoord(d.p2);
            if (!c1 || !c2) return null;
            const rx = Math.min(c1.x, c2.x);
            const ry = Math.min(c1.y, c2.y);
            const rw = Math.max(4, Math.abs(c2.x - c1.x));
            const rh = Math.max(4, Math.abs(c2.y - c1.y));
            return (
              <g key={d.id}>
                <rect
                  x={rx}
                  y={ry}
                  width={rw}
                  height={rh}
                  fill={isSelected ? 'var(--color-accent-soft)' : 'var(--color-cool-soft)'}
                  fillOpacity={0.35}
                  stroke={stroke}
                  strokeWidth={isSelected ? 1.75 : 1.15}
                  className={isDrawingMode ? 'pointer-events-none' : 'pointer-events-all cursor-move'}
                  onPointerDown={(e) => startDrag(e, d, 'body')}
                />
                {isSelected && !isDrawingMode && (
                  <>
                    <circle cx={c1.x} cy={c1.y} r={5} fill="var(--color-paper-2)" stroke={stroke} strokeWidth={1.75} className="pointer-events-all cursor-nwse-resize" onPointerDown={(e) => startDrag(e, d, 'p1')} />
                    <circle cx={c2.x} cy={c2.y} r={5} fill="var(--color-paper-2)" stroke={stroke} strokeWidth={1.75} className="pointer-events-all cursor-nwse-resize" onPointerDown={(e) => startDrag(e, d, 'p2')} />
                  </>
                )}
              </g>
            );
          }

          if (d.kind === 'fib') {
            return renderFib(d.p1, d.p2, { drawing: d, isSelected });
          }

          return null;
        })}

        {/* Vista previa línea horizontal */}
        {activeTool === 'hline' && hoverPoint && (() => {
          const y = priceToY(hoverPoint.price);
          if (y === null) return null;
          return <line x1={0} y1={y} x2={plotWidth} y2={y} stroke="var(--color-cool)" strokeWidth={1} strokeDasharray="4 4" opacity={0.7} className="pointer-events-none" />;
        })()}

        {/* Vista previa línea de tendencia */}
        {activeTool === 'trendline' && draftStart && hoverPoint && (() => {
          const c1 = pointToCoord(draftStart);
          const c2 = pointToCoord(hoverPoint);
          if (!c1 || !c2) return null;
          return (
            <g className="pointer-events-none">
              <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke="var(--color-cool)" strokeWidth={1.5} strokeDasharray="4 3" />
              <circle cx={c1.x} cy={c1.y} r={3} fill="var(--color-cool)" />
              <circle cx={c2.x} cy={c2.y} r={3} fill="var(--color-cool)" />
            </g>
          );
        })()}

        {/* Vista previa rectángulo */}
        {activeTool === 'rect' && draftStart && hoverPoint && (() => {
          const c1 = pointToCoord(draftStart);
          const c2 = pointToCoord(hoverPoint);
          if (!c1 || !c2) return null;
          return (
            <rect
              x={Math.min(c1.x, c2.x)}
              y={Math.min(c1.y, c2.y)}
              width={Math.max(2, Math.abs(c2.x - c1.x))}
              height={Math.max(2, Math.abs(c2.y - c1.y))}
              fill="var(--color-cool-soft)"
              fillOpacity={0.35}
              stroke="var(--color-cool)"
              strokeWidth={1.25}
              strokeDasharray="4 3"
              className="pointer-events-none"
            />
          );
        })()}

        {/* Vista previa Fibonacci */}
        {activeTool === 'fib' && draftStart && hoverPoint && renderFib(draftStart, hoverPoint, { isPreview: true })}

        {/* Regla de medir (en vivo o congelada) */}
        {activeRuler && renderRuler(activeRuler.p1, activeRuler.p2)}
      </g>
    </svg>
  );
}
