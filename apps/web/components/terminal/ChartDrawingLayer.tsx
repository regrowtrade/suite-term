'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { IChartApi, ISeriesApi, UTCTimestamp } from 'lightweight-charts';
import {
  MousePointer2,
  Plus,
  Ruler,
  Minus,
  TrendingUp,
  Square,
  SlidersHorizontal,
  Trash2,
  Eraser,
  ArrowUpRight, ArrowDownRight, Equal, Magnet, Lock, LockOpen, Eye, EyeOff, Undo2, Redo2,
} from 'lucide-react';
import { movePosition, positionError, positionScenario, positionStats, roundLevel, type PositionDrawing } from './chartPosition';
import { fibLevels } from './chartFibonacci';
import { shortcutBlocked } from './shortcuts';
import { formatPercentage, formatPrice, type NumberLocaleMode } from '@/app/lib/financialFormatters';
import { INTERVAL_SECONDS, type EmaCrossSignal, type OhlcCandle } from '@/app/lib/chartIndicators';

export type DrawingTool =
  | 'cursor'
  | 'ruler'
  | 'hline'
  | 'trendline'
  | 'channel'
  | 'long'
  | 'short'
  | 'rect'
  | 'fib';

export interface DrawingPoint {
  time: number; // UNIX epoch seconds
  price: number;
}

type DrawingStyle = {
  id: string;
  color?: string;
  locked?: boolean;
  width?: number;
  dash?: string;
  opacity?: number;
  left?: boolean;
  right?: boolean;
  reverse?: boolean;
  bands?: boolean;
  ratios?: number[];
};
export type ChartDrawing = DrawingStyle & (
  | { kind: 'hline'; price: number }
  | { kind: 'trendline' | 'rect' | 'fib'; p1: DrawingPoint; p2: DrawingPoint }
  | { kind: 'channel'; p1: DrawingPoint; p2: DrawingPoint; offset: number }
  | PositionDrawing
);

type DragHandle = 'p1' | 'p2' | 'hline' | 'body' | 'offset' | 'entry' | 'stop' | 'target' | 'end';

interface DragState {
  id: string;
  handle: DragHandle;
  originPoint: DrawingPoint;
  originDrawing: ChartDrawing;
}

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
      !!d && typeof d.id === 'string' && (
        d.kind === 'long' || d.kind === 'short' ? !positionError(d)
          : d.kind === 'hline' ? Number.isFinite(d.price)
          : 'p1' in d && ['trendline', 'rect', 'fib', 'channel'].includes(d.kind) && !!d.p1 && !!d.p2
            && [d.p1.price,d.p1.time,d.p2.price,d.p2.time].every(Number.isFinite)
            && (d.kind !== 'channel' || Number.isFinite(d.offset))
            && (d.ratios == null || (Array.isArray(d.ratios) && d.ratios.every(Number.isFinite)))
      )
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

export function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

interface ChartDrawingToolbarProps {
  arrow: boolean;
  activeTool: DrawingTool;
  onSelectTool: (tool: DrawingTool) => void;
  selectedId: string | null;
  drawingCount: number;
  onDeleteSelected: () => void;
  onClearAll: () => void;
  magnet: boolean;
  hidden: boolean;
  locked: boolean;
  toggle: (key: 'magnet' | 'hidden' | 'locked') => void;
  undo?: () => void;
  redo?: () => void;
}

const TOOLS: { id: DrawingTool; label: string; hint: string; icon: typeof MousePointer2 }[] = [
  { id: 'cursor', label: 'Cursor', hint: 'Modo normal / editar dibujos (Esc)', icon: MousePointer2 },
  { id: 'long', label: 'Posición Long', hint: 'Entrada y stop. Ajusta el objetivo arrastrando', icon: ArrowUpRight },
  { id: 'short', label: 'Posición Short', hint: 'Entrada y stop. Ajusta el objetivo arrastrando', icon: ArrowDownRight },
  { id: 'ruler', label: 'Regla', hint: 'Medir Δ precio, %, velas y tiempo', icon: Ruler },
  { id: 'hline', label: 'Línea H', hint: 'Línea horizontal de nivel', icon: Minus },
  { id: 'trendline', label: 'Tendencia', hint: 'Línea de tendencia (2 puntos)', icon: TrendingUp },
  { id: 'channel', label: 'Canal paralelo', hint: 'Origen, inclinación y anchura', icon: Equal },
  { id: 'rect', label: 'Rectángulo', hint: 'Zona / rango (2 puntos)', icon: Square },
  { id: 'fib', label: 'Fibonacci', hint: 'Retroceso de Fibonacci (2 puntos)', icon: SlidersHorizontal },
];

export function ChartDrawingToolbar({
  arrow,
  activeTool,
  onSelectTool,
  selectedId,
  drawingCount,
  onDeleteSelected,
  onClearAll,
  magnet, hidden, locked, toggle, undo, redo,
}: ChartDrawingToolbarProps) {
  return (
    <div
      className="drawing-rail flex flex-col items-center gap-0.5 py-1 px-0.5 border-r border-rule bg-paper-2 shrink-0 select-none z-20 overflow-y-auto terminal-scroll"
      role="toolbar"
      aria-label="Herramientas de dibujo del gráfico"
      aria-orientation="vertical"
    >
      {TOOLS.map((tool) => {
        const Icon = tool.id === 'cursor' && !arrow ? Plus : tool.icon;
        const active = activeTool === tool.id;
        return (
          <button
            key={tool.id}
            type="button"
            aria-pressed={active}
            aria-label={tool.label}
            data-tool={tool.id}
            title={active && tool.id === 'cursor' ? 'Opciones del cursor' : `${tool.label} — ${tool.hint}`}
            onClick={() => onSelectTool(tool.id)}
            className={`w-6 h-6 flex items-center justify-center rounded-chip border transition-colors cursor-pointer shrink-0 ${
              active
                ? 'bg-cool-soft border-cool text-cool'
                : 'border-transparent text-muted hover:text-ink hover:bg-paper-3'
            }`}
          >
            <Icon size={19} strokeWidth={1.5} aria-hidden="true" />
          </button>
        );
      })}

      <div className="w-4 h-px bg-rule my-0.5 shrink-0" aria-hidden="true" />
      {([
        ['magnet', 'Imán a precios de vela', magnet, Magnet],
        ['locked', 'Bloquear todos los dibujos', locked, locked ? Lock : LockOpen],
        ['hidden', 'Ocultar dibujos', hidden, hidden ? EyeOff : Eye],
      ] as const).map(([key, label, value, Icon]) => (
        <button key={key} type="button" aria-label={label} title={label} aria-pressed={value} onClick={() => toggle(key)}>
          <Icon size={15}/>
        </button>
      ))}
      <button type="button" disabled={!undo} title="Deshacer (Ctrl+Z)" aria-label="Deshacer" onClick={undo}><Undo2 size={15}/></button>
      <button type="button" disabled={!redo} title="Rehacer (Ctrl+Y)" aria-label="Rehacer" onClick={redo}><Redo2 size={15}/></button>

      <button
        type="button"
        disabled={!selectedId}
        aria-label="Eliminar dibujo seleccionado"
        title="Eliminar dibujo seleccionado (Supr)"
        onClick={onDeleteSelected}
        className="w-6 h-6 flex items-center justify-center rounded-chip border border-transparent text-muted hover:text-bad hover:bg-bad-soft/50 disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors shrink-0"
      >
        <Trash2 size={12} aria-hidden="true" />
      </button>

      <button
        type="button"
        disabled={drawingCount === 0}
        aria-label="Limpiar todos los dibujos"
        title={`Limpiar dibujos (${drawingCount})`}
        onClick={onClearAll}
        className="relative w-6 h-6 flex items-center justify-center rounded-chip border border-transparent text-muted hover:text-bad hover:bg-bad-soft/50 disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors shrink-0"
      >
        <Eraser size={12} aria-hidden="true" />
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
  emaCrosses: EmaCrossSignal[];
  onDrawingsChange: (next: ChartDrawing[]) => void;
  selectedId: string | null;
  onSelectDrawing: (id: string | null) => void;
  onEdit: () => void;
  ready: boolean;
  magnet: boolean;
  locked: boolean;
  wallet: number | null;
  riskPct: number;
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
  emaCrosses,
  onDrawingsChange,
  selectedId,
  onSelectDrawing,
  onEdit,
  ready,
  magnet, locked, wallet, riskPct,
}: ChartDrawingOverlayProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<{
    width: number;
    height: number;
    chart: IChartApi | null;
    series: ISeriesApi<'Candlestick'> | null;
    lastTime: number;
    lastIndex: number;
  }>({ width: 0, height: 0, chart: null, series: null, lastTime: 0, lastIndex: -1 });

  const [draftStart, setDraftStart] = useState<DrawingPoint | null>(null);
  const [hoverPoint, setHoverPoint] = useState<DrawingPoint | null>(null);
  const [rulerPoints, setRulerPoints] = useState<{ p1: DrawingPoint; p2: DrawingPoint } | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [moving, setMoving] = useState<ChartDrawing | null>(null);
  const dragResult = useRef<ChartDrawing | null>(null);
  const [channelEnd, setChannelEnd] = useState<DrawingPoint | null>(null);
  const [quickMeasure, setQuickMeasure] = useState(false);
  const drawingsRef = useRef(drawings);

  useEffect(() => {
    drawingsRef.current = drawings;
  }, [drawings]);

  const barSeconds = INTERVAL_SECONDS[interval] ?? 900;

  // La capa SVG es hermana del gráfico y recibe la rueda encima de los dibujos.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const zoom = (event: WheelEvent) => {
      const chart = chartRef.current;
      if (!chart || event.ctrlKey || event.metaKey) return;
      const wheel = new WheelEvent('wheel', {
        bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY,
        deltaMode: event.deltaMode, deltaX: event.deltaX, deltaY: event.deltaY, shiftKey: event.shiftKey,
      });
      if (!chart.chartElement().dispatchEvent(wheel)) event.preventDefault();
    };
    svg.addEventListener('wheel', zoom, { passive: false });
    return () => svg.removeEventListener('wheel', zoom);
  }, [chartRef, size.width, size.height, ready]);

  const [previousTool, setPreviousTool] = useState(activeTool);
  if (previousTool !== activeTool) {
    setPreviousTool(activeTool);
    setDraftStart(null);
    setChannelEnd(null);
    setHoverPoint(null);
    setRulerPoints(null);
  }
  useEffect(() => {
    if (activeTool !== 'cursor') {
      onSelectDrawing(null);
    }
  }, [activeTool, onSelectDrawing]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (shortcutBlocked(e)) return;

      if (e.key === 'Escape') {
        if (dragState) {
          setDragState(null);
          setMoving(null);
        } else if (draftStart) {
          setDraftStart(null);
          setChannelEnd(null);
        } else if (rulerPoints) {
          setRulerPoints(null);
        } else if (activeTool !== 'cursor') {
          onToolChange('cursor');
        } else if (selectedId) {
          onSelectDrawing(null);
        }
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId && !locked && !drawings.find(d => d.id === selectedId)?.locked) {
        e.preventDefault();
        onDrawingsChange(drawings.filter((d) => d.id !== selectedId));
        onSelectDrawing(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTool, draftStart, dragState, drawings, onDrawingsChange, onSelectDrawing, onToolChange, rulerPoints, selectedId, locked]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !ready) return;

    const updateSize = () => {
      const lastTime = candlesRef.current.at(-1)?.time ?? 0;
      setSize({
        width: el.clientWidth, height: el.clientHeight,
        chart: chartRef.current, series: seriesRef.current,
        lastIndex: chartRef.current?.timeScale().timeToIndex(lastTime as UTCTimestamp) ?? -1, lastTime,
      });
    };

    const ro = new ResizeObserver(updateSize);
    ro.observe(el);

    let raf = 0;
    const trigger = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        updateSize();
      });
    };

    trigger();
    const series = seriesRef.current;
    const chartElement = chartRef.current?.chartElement();
    const primitive = { updateAllViews: trigger };
    series?.attachPrimitive(primitive);

    return () => {
      ro.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
      if (chartElement?.isConnected) series?.detachPrimitive(primitive);
    };
  }, [chartRef, seriesRef, candlesRef, containerRef, ready]);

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
          const last = candles[candles.length - 1].time;
          const lastIdx = ts.timeToIndex(last as UTCTimestamp);
          if (lastIdx != null) time = last + Math.round(logical - lastIdx) * barSeconds;
        }
      }

      if (time === null || !Number.isFinite(time)) return null;
      const candle = magnet ? candlesRef.current.find(c => c.time === time) : null;
      const nearest = candle ? [candle.open, candle.high, candle.low, candle.close].reduce((a,b) =>
        Math.abs(a-price) < Math.abs(b-price) ? a : b) : price;
      const rounded = roundLevel(nearest, tickSize);
      return rounded > 0 ? { time, price: rounded } : null;
    },
    [barSeconds, candlesRef, chartRef, seriesRef, magnet, tickSize]
  );

  const pointToCoord = useCallback(
    (pt: DrawingPoint): { x: number; y: number } | null => {
      const { chart, series } = size;
      if (!chart || !series) return null;

      const y = series.priceToCoordinate(pt.price);
      if (y === null || !Number.isFinite(y)) return null;

      const ts = chart.timeScale();
      let x = ts.timeToCoordinate(pt.time as UTCTimestamp);
      if (x === null || !Number.isFinite(x)) {
        if (size.lastIndex >= 0) {
          const deltaBars = (pt.time - size.lastTime) / barSeconds;
          const logical = size.lastIndex + deltaBars;
          x = ts.logicalToCoordinate(logical as unknown as Parameters<typeof ts.logicalToCoordinate>[0]);
        }
      }
      if (x === null || !Number.isFinite(x)) return null;
      return { x, y };
    },
    [barSeconds, size]
  );

  const priceToY = useCallback(
    (price: number): number | null => {
      const series = size.series;
      if (!series) return null;
      const y = series.priceToCoordinate(price);
      return y !== null && Number.isFinite(y) ? y : null;
    },
    [size.series]
  );

  useEffect(() => {
    const surface = svgRef.current?.parentElement;
    if (!surface || activeTool !== 'cursor') return;
    let origin: DrawingPoint | null = null;
    const down = (e: PointerEvent) => {
      if (!e.shiftKey || e.button !== 0 || (e.target as Element).closest('button, input, select')) return;
      origin = coordToPoint(e.clientX, e.clientY);
      if (!origin) return;
      e.preventDefault();
      e.stopPropagation();
      setQuickMeasure(true);
      setRulerPoints({p1: origin, p2: origin});
    };
    const move = (e: PointerEvent) => {
      if (!origin) return;
      const pt = coordToPoint(e.clientX, e.clientY);
      if (pt) setRulerPoints({p1: origin, p2: pt});
    };
    const up = () => {
      if (origin) setQuickMeasure(false);
      origin = null;
    };
    surface.addEventListener('pointerdown', down, true);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      surface.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [activeTool, coordToPoint, size.width, size.height, ready]);

  // Una sola operación de historial y almacenamiento por arrastre.
  useEffect(() => {
    if (!dragState) return;
    const onMove = (e: PointerEvent) => {
      const pt = coordToPoint(e.clientX, e.clientY);
      if (!pt) return;
      const dTime = pt.time - dragState.originPoint.time;
      const dPrice = pt.price - dragState.originPoint.price;
      const orig = dragState.originDrawing;
      const handle = dragState.handle;
      const shift = (price: number) => roundLevel(price + dPrice, tickSize);
      let next: ChartDrawing;
      if (orig.kind === 'hline') next = { ...orig, price: pt.price };
      else if ('entry' in orig) {
        if (handle === 'end') next = { ...orig, end: pt.time };
        else if (handle === 'body') next = { ...orig, start: orig.start+dTime, end: orig.end+dTime,
          entry: shift(orig.entry), stop: shift(orig.stop), target: shift(orig.target),
          initialStop: orig.initialStop == null ? undefined : shift(orig.initialStop) };
        else if (handle==='entry' || handle==='stop' || handle==='target') {
          next = movePosition(orig, { [handle]: magnet ? pt.price : shift(orig[handle]) });
        } else return;
        if (positionError(next)) return;
      } else {
        if (handle === 'p1' || handle === 'p2') next = { ...orig, [handle]: pt };
        else if (orig.kind === 'channel' && handle === 'offset') next = { ...orig, offset: pt.price - orig.p2.price };
        else next = { ...orig, p1: { time: orig.p1.time + dTime, price: shift(orig.p1.price) },
          p2: { time: orig.p2.time + dTime, price: shift(orig.p2.price) } };
        const low = Math.min(next.p1.price, next.p2.price);
        if (low <= 0 || (next.kind === 'channel' && (next.p1.time === next.p2.time || !next.offset || low + next.offset <= 0))) return;
      }
      dragResult.current = next;
      setMoving(next);
    };
    const cancel = () => { setMoving(null); setDragState(null); };
    const onUp = () => {
      const last = dragResult.current;
      if (last) onDrawingsChange(drawingsRef.current.map(item => item.id === last.id ? last : item));
      cancel();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cancel);
    };
  }, [coordToPoint, dragState, onDrawingsChange, tickSize, magnet]);

  const startDrag = (e: React.PointerEvent, drawing: ChartDrawing, handle: DragHandle) => {
    if (activeTool !== 'cursor') return;
    e.stopPropagation();
    e.preventDefault();
    const pt = coordToPoint(e.clientX, e.clientY);
    if (!pt) return;
    onSelectDrawing(drawing.id);
    if (drawing.locked || locked) return;
    dragResult.current = null;
    setDragState({
      id: drawing.id,
      handle,
      originPoint: pt,
      originDrawing: drawing,
    });
  };

  const priceScaleWidth = size.chart?.priceScale('right').width() ?? 0;
  const plotWidth = Math.max(0, size.width - priceScaleWidth);
  const plotHeight = size.chart?.panes()[0]?.getHeight() ?? Math.max(0, size.height - 24);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activeTool === 'cursor') return;
    const pt = coordToPoint(e.clientX, e.clientY);
    if (pt) setHoverPoint(pt);
  };

  const handlePointerLeave = () => {
    if (activeTool !== 'cursor') setHoverPoint(null);
  };

  const channelOffset = (start: DrawingPoint, end: DrawingPoint, third: DrawingPoint) =>
    third.price - start.price - (end.price - start.price) * (third.time - start.time) / (end.time - start.time);

  const positionAt = (start: DrawingPoint, stop: DrawingPoint): ChartDrawing & PositionDrawing => {
    const dist = Math.abs(start.price - stop.price) * (activeTool === 'long' ? 1 : -1);
    return {
      id: 'preview', kind: activeTool === 'long' ? 'long' : 'short', start: start.time,
      end: stop.time > start.time ? stop.time : start.time + 18 * barSeconds,
      entry: start.price, stop: stop.price, target: roundLevel(start.price + dist * 2, tickSize),
      riskPct, leverage: 1, mode: 'stop', rebuys: 0, distance: 1,
    };
  };

  const handleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (activeTool === 'cursor') return;
    e.stopPropagation();
    const pt = coordToPoint(e.clientX, e.clientY);
    if (!pt || e.nativeEvent.offsetX > plotWidth || e.nativeEvent.offsetY > plotHeight) return;

    if (activeTool === 'channel' || activeTool === 'long' || activeTool === 'short') {
      if (!draftStart) { setDraftStart(pt); return; }
      if (activeTool === 'channel' && !channelEnd) {
        if (pt.time !== draftStart.time) setChannelEnd(pt);
        return;
      }
      const id = makeId(activeTool);
      if (activeTool === 'channel' && channelEnd) {
        const offset = channelOffset(draftStart, channelEnd, pt);
        if (!offset || Math.min(channelEnd.price, draftStart.price) + offset <= 0) return;
        onDrawingsChange([...drawings, {id, kind:'channel', p1:draftStart, p2:channelEnd, offset}]);
      } else {
        const position = positionAt(draftStart, pt);
        if (positionError(position)) return;
        onDrawingsChange([...drawings, {...position, id}]);
      }
      onSelectDrawing(id);
      onToolChange('cursor');
      return;
    }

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
    const bars = Math.abs(Math.round(deltaSec / barSeconds));
    const isUp = deltaPrice >= 0;

    const rx = Math.min(c1.x, c2.x);
    const ry = Math.min(c1.y, c2.y);
    const rw = Math.max(1, Math.abs(c2.x - c1.x));
    const rh = Math.max(1, Math.abs(c2.y - c1.y));

    const tone = isUp ? 'var(--color-ok)' : 'var(--color-bad)';
    const fill = isUp ? 'var(--color-ok-soft)' : 'var(--color-bad-soft)';

    const boxWidth = 192;
    const boxHeight = 60;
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
            <span className="measured text-[10px] text-ink">{fmtPrice(p1.price)} → {fmtPrice(p2.price)}</span>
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
    const d = opts?.drawing;
    const xLeft = d?.left ? 0 : Math.min(c1.x, c2.x);
    const xRight = d?.right ? plotWidth : Math.max(c1.x, c2.x);
    const width = Math.max(1, xRight - xLeft);
    const interactive = !opts?.isPreview && !isDrawingMode && opts?.drawing;
    const levels = fibLevels(p1.price, p2.price, d?.ratios, d?.reverse).flatMap(level => {
      const y = priceToY(level.price);
      return y == null ? [] : [{ ...level, y, color: d?.color ?? level.color }];
    });
    const outside = xLeft > 125;
    const move = (e: React.PointerEvent) => { if (d) startDrag(e, d, 'body'); };

    return (
      <g key={opts?.drawing?.id ?? 'fib-preview'} data-drawing="fib" onDoubleClick={interactive ? onEdit : undefined}>
        {d?.bands !== false && levels.slice(1).map(({ y, color, ratio }, i) =>
          <rect key={ratio} x={xLeft} width={width} y={Math.min(y, levels[i].y)}
            height={Math.abs(y - levels[i].y)} fill={color} fillOpacity={(d?.opacity ?? 0.95) * 0.19}
            className="pointer-events-none"/>)}
        {/* Diagonal anchor line */}
        <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke="var(--color-muted)" strokeWidth={1} strokeDasharray="3 3" className="pointer-events-none" />
        {interactive && <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke="transparent" strokeWidth={10}
          className="pointer-events-stroke cursor-move" onPointerDown={move}/>}
        {levels.map(({ ratio, price, y, color }, i) => {
          const close = i > 0 && Math.abs(levels[i-1].y - y) < 13;
          return (
            <g key={ratio} className="pointer-events-none">
              <line x1={xLeft} y1={y} x2={xLeft + width} y2={y} stroke={color} strokeDasharray={d?.dash}
                strokeWidth={d?.width ?? 1} opacity={opts?.isPreview ? 0.75 : d?.opacity ?? 0.95} />
              {interactive && <line x1={xLeft} y1={y} x2={xLeft + width} y2={y} stroke="transparent"
                strokeWidth={7} className="pointer-events-stroke cursor-move" onPointerDown={move}/>}
              <text x={outside ? xLeft - 7 : Math.max(xLeft + 4, 4)} y={outside ? y + 4 : y - 3}
                dx={close ? (outside ? -115 : 115) : 0} textAnchor={outside ? 'end' : 'start'}
                fontSize={11} fill={color} stroke="var(--color-paper-3)" strokeWidth={2} paintOrder="stroke"
                className={interactive ? 'pointer-events-all cursor-move' : 'pointer-events-none'} onPointerDown={move}>
                {ratio} ({fmtPrice(price)})
              </text>
            </g>
          );
        })}
        {opts?.isSelected && interactive && !d?.locked && !locked && (
          <>
            <circle cx={c1.x} cy={c1.y} r={5} fill="var(--color-paper-2)" stroke="var(--color-accent)" strokeWidth={1.75} className="pointer-events-all cursor-nwse-resize" onPointerDown={(e) => startDrag(e, opts.drawing!, 'p1')} />
            <circle cx={c2.x} cy={c2.y} r={5} fill="var(--color-paper-2)" stroke="var(--color-accent)" strokeWidth={1.75} className="pointer-events-all cursor-nwse-resize" onPointerDown={(e) => startDrag(e, opts.drawing!, 'p2')} />
          </>
        )}
      </g>
    );
  };

  const handle = (drawing: ChartDrawing, name: DragHandle, x: number, y: number) =>
    !locked && !drawing.locked && selectedId === drawing.id && !isDrawingMode && (
      <circle data-handle={name} cx={x} cy={y} r={5} fill="var(--color-paper-2)" stroke="var(--color-cool)"
        strokeWidth={1.7} className="pointer-events-all cursor-grab" onPointerDown={e => startDrag(e, drawing, name)} />
    );

  const renderTrend = (d: ChartDrawing & {p1:DrawingPoint; p2:DrawingPoint}, preview = false) => {
    const a = pointToCoord(d.p1), b = pointToCoord(d.p2);
    if (!a || !b) return null;
    const offset = d.kind === 'channel' ? (priceToY(d.p2.price + d.offset) ?? b.y) - b.y : 0;
    const slope = a.x === b.x ? 0 : (b.y-a.y)/(b.x-a.x);
    const left = a.x < b.x ? a : b, right = left === a ? b : a;
    const x1 = d.left && a.x !== b.x ? 0 : left.x;
    const x2 = d.right && a.x !== b.x ? plotWidth : right.x;
    const y1 = left.y + slope*(x1-left.x), y2 = right.y + slope*(x2-right.x);
    const color = d.color ?? 'var(--color-cool)';
    const movable = !preview && !isDrawingMode;
    return <g key={d.id} data-drawing={d.kind}>
      {offset !== 0 && <polygon points={`${x1},${y1} ${x2},${y2} ${x2},${y2+offset} ${x1},${y1+offset}`}
        fill={color} fillOpacity={d.opacity ?? 0.1} className={movable ? 'pointer-events-all cursor-move' : 'pointer-events-none'}
        onPointerDown={e => startDrag(e,d,'body')}/>}
      {(d.kind === 'channel' ? [0,0.5,1] : [0]).map(t =>
        <g key={t}>
          <line x1={x1} y1={y1+t*offset} x2={x2} y2={y2+t*offset} stroke={color}
            strokeWidth={d.width ?? 1.4} strokeDasharray={preview || t === 0.5 ? '5 4' : d.dash} className="pointer-events-none"/>
          {movable && <line x1={x1} y1={y1+t*offset} x2={x2} y2={y2+t*offset} stroke="transparent" strokeWidth={10}
            className="pointer-events-stroke cursor-move" onPointerDown={e => startDrag(e,d,'body')}/>}
        </g>)}
      {handle(d,'p1',a.x,a.y)}{handle(d,'p2',b.x,b.y)}
      {d.kind === 'channel' && handle(d,'offset',b.x,b.y+offset)}
    </g>;
  };

  const renderPosition = (d: ChartDrawing & PositionDrawing, preview = false) => {
    const a = pointToCoord({time:d.start, price:d.entry}), b = pointToCoord({time:d.end, price:d.stop});
    const target = priceToY(d.target);
    if (!a || !b || target == null) return null;
    const stats = positionStats(d, wallet);
    const x = Math.min(a.x,b.x), w = Math.abs(b.x-a.x);
    if (x > plotWidth || x + w < 0) return null;
    const good = 'var(--color-ok)', bad = 'var(--color-bad)';
    const movable = !isDrawingMode && !preview && !locked;
    const editable = movable && !d.locked;
    const stopColor = d.initialStop != null ? good : bad;
    // Deja libres los dos tiradores de entrada cuando hay espacio en la zona de beneficio.
    const entryY = Math.abs(target - a.y) > 36 && d.initialStop == null
      ? a.y + Math.sign(target - a.y) * 16 : a.y;
    const pct = (v: number) => `${(Math.abs(v-d.entry)/d.entry*100).toFixed(2)}%`;
    const {rr,levels} = stats ?? positionScenario(d);
    const text = (y:number, value:string, color:string, name: 'target'|'stop'|'entry') => {
      const labelWidth = Math.min(plotWidth, value.length * 6.25 + 16);
      const labelX = Math.max(0, Math.min(plotWidth-labelWidth, x+(w-labelWidth)/2));
      return <g className={movable?'pointer-events-all cursor-ns-resize':'pointer-events-none'} data-level={name}
        onPointerDown={e=>startDrag(e,d,name)}>
        <title>Arrastra para ajustar · Doble clic para editar el riesgo</title>
        <rect x={labelX} y={y-10} width={labelWidth} height={20} rx={3} fill={color}/>
        <text x={labelX+labelWidth/2} y={y+3.5} textAnchor="middle" fontFamily="Arial, sans-serif" fontSize={11} fontWeight={600}
          textLength={Math.max(1,labelWidth-12)} lengthAdjust="spacingAndGlyphs" fill="var(--color-paper-3)">{value}</text>
      </g>;
    };
    return <g key={d.id} data-drawing={d.kind} onDoubleClick={editable ? onEdit : undefined}>
      {[target, b.y].map((y,i) => <rect key={i} x={x} width={w} y={Math.min(a.y,y)} height={Math.abs(a.y-y)}
        fill={i ? stopColor : good} fillOpacity={d.opacity ?? 0.21} stroke={i ? stopColor : good} strokeWidth={d.width ?? 1} strokeDasharray={d.dash}
        className={movable ? 'pointer-events-all cursor-move' : 'pointer-events-none'} onPointerDown={e=>startDrag(e,d,'body')}/>)}
      <line x1={x} x2={x+w} y1={a.y} y2={a.y} stroke={d.color ?? 'var(--color-ink-2)'} strokeWidth={1.5}/>
      {levels.map((price,i) => {
        const y = priceToY(price);
        return y == null ? null : <line key={i} x1={x} x2={x+w} y1={y} y2={y} stroke="var(--color-accent)" strokeDasharray="4 3"/>;
      })}
      {movable && ([['entry',a.y],['target',target],['stop',b.y]] as const).map(([name,y])=>
        <line key={name} x1={x} x2={x+w} y1={y} y2={y} stroke="transparent" strokeWidth="10"
          className="pointer-events-stroke cursor-ns-resize" onPointerDown={e=>startDrag(e,d,name)}/>)}
      {text(target + Math.sign(target-a.y)*16,`TP ${fmtPrice(d.target)}  ${pct(d.target)}${stats ? `  +${stats.reward.toFixed(2)} USDT` : ''}`,good,'target')}
      {text(entryY,`Plan ${d.kind.toUpperCase()} ${fmtPrice(d.entry)} · 1:${rr.toFixed(2)}${stats ? ` · Cant. ${Number(stats.qty.toPrecision(5))}` : ''}`,'var(--color-ink)','entry')}
      {text(d.initialStop != null && Math.abs(b.y-a.y)>22 ? b.y :
        d.kind==='long'?Math.max(b.y+11,a.y+20):Math.min(b.y-11,a.y-20),`${d.mode==='stop'?'SL':'Gatillo'} ${fmtPrice(d.stop)}  ${pct(d.stop)}${stats ? `  ${stats.stopPnl>0?'+':''}${stats.stopPnl.toFixed(2)} USDT` : ''}`,stopColor,'stop')}
      {handle(d,'entry',a.x,a.y)}{handle(d,'target',a.x,target)}
      {handle(d,'stop',Math.abs(b.y-a.y)<14 ? x+w/2 : a.x,b.y)}{handle(d,'end',b.x,a.y)}
    </g>;
  };

  if (!ready || size.width <= 0 || size.height <= 0) return null;

  const isDrawingMode = activeTool !== 'cursor' || quickMeasure;
  const projection = (activeTool === 'long' || activeTool === 'short') && draftStart && hoverPoint ? positionAt(draftStart, hoverPoint) : null;
  const hint = activeTool === 'long' || activeTool === 'short'
    ? !draftStart ? 'Marca la entrada' : `Marca el stop ${activeTool === 'long' ? 'debajo' : 'encima'} de la entrada`
    : activeTool === 'fib' ? draftStart ? 'Marca el final del retroceso' : 'Marca el inicio del retroceso'
    : activeTool === 'channel' ? !draftStart ? 'Marca el origen' : !channelEnd ? 'Define la inclinación' : 'Ajusta la anchura' : '';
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
      style={{touchAction:isDrawingMode ? 'none' : undefined}}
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

      <g clipPath="url(#regrow-chart-plot-clip)" className={locked ? 'drawing-locked' : undefined}>
        {emaCrosses.map(({ direction, from, to }) => {
          // Interpolar en pantalla para seguir el cruce entre velas incluso en escala logarítmica.
          const a = pointToCoord({ time: from.time, price: from.fast });
          const b = pointToCoord({ time: to.time, price: to.fast });
          const slowA = priceToY(from.slow), slowB = priceToY(to.slow);
          if (!a || !b || slowA == null || slowB == null || b.x < 0 || a.x > plotWidth) return null;
          const start = Math.abs(a.y - slowA), end = Math.abs(b.y - slowB);
          const t = start + end === 0 ? 0.5 : start / (start + end);
          return <circle key={to.time} data-ema-cross={direction} r={3}
            cx={a.x + (b.x - a.x) * t} cy={a.y + (b.y - a.y) * t}
            fill={direction === 'bull' ? 'var(--color-ok)' : 'var(--color-bad)'}
            stroke="var(--color-paper-3)" strokeWidth={0.8} className="pointer-events-none"/>;
        })}
        {drawings.map((item) => {
          const d = moving?.id === item.id ? moving : item;
          const isSelected = d.id === selectedId && !d.locked && !locked;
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
                  strokeWidth={d.width ?? (isSelected ? 2 : 1.25)}
                  strokeDasharray={d.dash}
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

          if (d.kind === 'trendline' || d.kind === 'channel') return renderTrend(d);
          if ('entry' in d) return renderPosition(d);

          if (d.kind === 'rect') {
            const c1 = pointToCoord(d.p1);
            const c2 = pointToCoord(d.p2);
            if (!c1 || !c2) return null;
            const rx = d.left ? 0 : Math.min(c1.x, c2.x);
            const ry = Math.min(c1.y, c2.y);
            const rw = Math.max(4, (d.right ? plotWidth : Math.max(c1.x,c2.x))-rx);
            const rh = Math.max(4, Math.abs(c2.y - c1.y));
            return (
              <g key={d.id}>
                <rect
                  x={rx}
                  y={ry}
                  width={rw}
                  height={rh}
                  fill={stroke}
                  fillOpacity={d.opacity ?? 0.12}
                  stroke={stroke}
                  strokeWidth={d.width ?? (isSelected ? 1.75 : 1.15)}
                  strokeDasharray={d.dash}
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

        {/* Vistas previas de posición, canal y Fibonacci */}
        {projection && !positionError(projection) && renderPosition(projection,true)}
        {activeTool === 'channel' && draftStart && hoverPoint && renderTrend({id:'preview',kind:'channel',
          p1:draftStart, p2:channelEnd ?? hoverPoint, offset:channelEnd ? channelOffset(draftStart,channelEnd,hoverPoint) : 0},true)}
        {hint && <text x={45} y={plotHeight-12} fill="var(--color-ink)" fontSize={12} stroke="var(--color-paper-3)" strokeWidth={3} paintOrder="stroke">{hint}</text>}
        {activeTool === 'fib' && draftStart && hoverPoint && renderFib(draftStart, hoverPoint, { isPreview: true })}

        {/* Regla de medir (en vivo o congelada) */}
        {activeRuler && renderRuler(activeRuler.p1, activeRuler.p2)}
      </g>
      {isDrawingMode && hoverPoint && (() => {
        const pos = pointToCoord(hoverPoint);
        if (!pos || pos.x < 0 || pos.x > plotWidth || pos.y < 0 || pos.y > plotHeight) return null;
        const { x, y } = pos;
        const time = size.chart?.options().localization.timeFormatter?.(hoverPoint.time as UTCTimestamp);
        const tx = Math.max(0, Math.min(plotWidth - 130, x - 65));
        return <g className="pointer-events-none" fill="var(--color-ink)" fontSize={11} textAnchor="middle">
          <path d={`M0 ${y}H${plotWidth} M${x} 0V${plotHeight}`} stroke="var(--color-muted)" strokeDasharray="6 5"/>
          <rect x={plotWidth} width={priceScaleWidth} y={y-9} height={18} fill="var(--color-rule-2)"/>
          <text x={plotWidth+priceScaleWidth/2} y={y+4}>{fmtPrice(hoverPoint.price)}</text>
          <rect x={tx} width={130} y={plotHeight} height={22} fill="var(--color-rule-2)"/>
          <text x={tx+65} y={plotHeight+14}>{time}</text>
        </g>;
      })()}
    </svg>
  );
}
