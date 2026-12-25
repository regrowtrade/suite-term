'use client';

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { usePageVisible } from '@/app/hooks/usePanelRead';
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  ColorType,
  LineStyle,
  IChartApi,
  ISeriesApi,
  IPriceLine,
  UTCTimestamp,
} from 'lightweight-charts';
import { engineApi } from '@/app/lib/engineClient';
import { Loader2, RefreshCw, Maximize2, Minimize2, Crosshair, RotateCcw, Eye, EyeOff } from 'lucide-react';

interface CandleItem {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type PriceLineRole = 'ok' | 'bad' | 'accent' | 'cool' | 'muted';
export type PriceLineBasis = 'confirmed' | 'planned' | 'unverified';

export interface ChartPriceLineSpec {
  price: number;
  title: string;
  role: PriceLineRole;
  basis: PriceLineBasis;
  dashed?: boolean;
  lineWidth?: 1 | 2;
}

interface PriceLadderChartProps {
  symbol: string;
  priceLines: ChartPriceLineSpec[];
  markPrice?: number | null;
  confirmedLabel?: string;
  onLastPrice?: (symbol: string, price: number, time: number) => void;
  onSelectPrice?: (price: number) => void;
  fillContainer?: boolean;
}

const INTERVALS = ['1m', '5m', '15m', '1h', '4h'] as const;
const IND_STORAGE_KEY = 'regrow.terminal.indicators.v1';

interface IndicatorPrefs {
  volume: boolean;
  ema: boolean;
  emaPeriod: number;
  sma: boolean;
  smaPeriod: number;
  vwap: boolean;
  showLevels: boolean;
}

const DEFAULT_IND: IndicatorPrefs = {
  volume: true,
  ema: false,
  emaPeriod: 20,
  sma: false,
  smaPeriod: 50,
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
      vwap: typeof parsed.vwap === 'boolean' ? parsed.vwap : DEFAULT_IND.vwap,
      showLevels: typeof parsed.showLevels === 'boolean' ? parsed.showLevels : DEFAULT_IND.showLevels,
    };
  } catch {
    return DEFAULT_IND;
  }
}

function computeSMA(candles: CandleItem[], period: number) {
  const out: { time: UTCTimestamp; value: number }[] = [];
  if (period < 2 || candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < candles.length; i += 1) {
    sum += candles[i].close;
    if (i >= period) sum -= candles[i - period].close;
    if (i >= period - 1) {
      out.push({ time: candles[i].time as UTCTimestamp, value: sum / period });
    }
  }
  return out;
}

function computeEMA(candles: CandleItem[], period: number) {
  const out: { time: UTCTimestamp; value: number }[] = [];
  if (period < 2 || candles.length < period) return out;
  const k = 2 / (period + 1);
  let ema = candles.slice(0, period).reduce((acc, c) => acc + c.close, 0) / period;
  out.push({ time: candles[period - 1].time as UTCTimestamp, value: ema });
  for (let i = period; i < candles.length; i += 1) {
    ema = candles[i].close * k + ema * (1 - k);
    out.push({ time: candles[i].time as UTCTimestamp, value: ema });
  }
  return out;
}

function computeSessionVWAP(candles: CandleItem[]) {
  // VWAP de sesión UTC: reinicia exactamente al cambiar el día UTC (86400s). Omite puntos sin volumen positivo.
  const out: { time: UTCTimestamp; value: number }[] = [];
  let currentDay = -1;
  let pv = 0;
  let vol = 0;
  for (const c of candles) {
    const day = Math.floor(c.time / 86400);
    if (day !== currentDay) {
      currentDay = day;
      pv = 0;
      vol = 0;
    }
    const v = Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0;
    const typical = (c.high + c.low + c.close) / 3;
    pv += typical * v;
    vol += v;
    if (vol > 0) {
      out.push({ time: c.time as UTCTimestamp, value: pv / vol });
    }
  }
  return out;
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
  confirmedLabel = 'Binance',
  onLastPrice,
  onSelectPrice,
  fillContainer = false,
}: PriceLadderChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const emaSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const smaSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const lineRefs = useRef<IPriceLine[]>([]);
  const candlesRef = useRef<CandleItem[]>([]);
  const paletteRef = useRef<ReturnType<typeof readChartPalette> | null>(null);
  const onLastPriceRef = useRef(onLastPrice);
  const onSelectPriceRef = useRef(onSelectPrice);

  const [interval, setInterval] = useState<(typeof INTERVALS)[number]>('15m');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [maximized, setMaximized] = useState(false);
  const [pickedFlash, setPickedFlash] = useState<number | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  const [stream, setStream] = useState('Conectando');
  const [candlesRev, setCandlesRev] = useState(0);
  const [ind, setInd] = useState<IndicatorPrefs>(() => readIndicatorPrefs());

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
        vertLines: { color: pal.rule, style: LineStyle.Dotted },
        horzLines: { color: pal.rule, style: LineStyle.Dotted },
      },
      crosshair: {
        vertLine: { color: pal.cool, width: 1, style: LineStyle.Dashed },
        horzLine: { color: pal.cool, width: 1, style: LineStyle.Dashed },
      },
      rightPriceScale: {
        borderColor: pal.rule,
      },
      timeScale: {
        borderColor: pal.rule,
        timeVisible: true,
        secondsVisible: false,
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
    });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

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

    chart.subscribeClick((param) => {
      if (!param.point || !onSelectPriceRef.current) return;
      const price = series.coordinateToPrice(param.point.y);
      if (price && Number.isFinite(price) && price > 0) {
        const clean = Number(price.toPrecision(7));
        onSelectPriceRef.current(clean);
        setPickedFlash(clean);
      }
    });

    chartRef.current = chart;
    seriesRef.current = series;
    volSeriesRef.current = volSeries;
    emaSeriesRef.current = emaSeries;
    smaSeriesRef.current = smaSeries;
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
          vertLines: { color: nextPal.rule, style: LineStyle.Dotted },
          horzLines: { color: nextPal.rule, style: LineStyle.Dotted },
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
      vwapSeriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (pickedFlash === null) return;
    const t = setTimeout(() => setPickedFlash(null), 2600);
    return () => clearTimeout(t);
  }, [pickedFlash]);

  // 2. Cargar velas históricas + WebSocket público de Binance Futures
  const visible = usePageVisible();
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let lastEvent = 0;
    let lastExchangeTime = 0;
    let lastBar = 0;
    const barSeconds = Number(interval.slice(0, -1)) * (interval.endsWith('m') ? 60 : 3600);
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
      setError(null);
      try {
        const res = await engineApi.getKlines(symbol, interval, 240);
        if (!active || !seriesRef.current) return;
        if (res.symbol !== symbol || res.interval !== interval || !res.candles.length) {
          throw new Error('Histórico sin verificar');
        }

        candlesRef.current = res.candles;
        const formatted = res.candles.map((c) => ({
          time: c.time as UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }));
        const range = lastBar ? chartRef.current?.timeScale().getVisibleRange() : null;
        seriesRef.current.setData(formatted);
        if (range) chartRef.current?.timeScale().setVisibleRange(range);
        else chartRef.current?.timeScale().fitContent();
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
            };
            const list = candlesRef.current;
            if (list.length && list[list.length - 1].time === nextCandle.time) {
              list[list.length - 1] = nextCandle;
            } else {
              list.push(nextCandle);
              if (list.length > 500) list.shift();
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
  }, [symbol, interval, reloadNonce, visible]);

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
              color: c.close >= c.open ? pal.ok : pal.bad,
            }))
          : []
      );
    }
    if (emaSeriesRef.current) {
      emaSeriesRef.current.setData(ind.ema ? computeEMA(candles, ind.emaPeriod) : []);
    }
    if (smaSeriesRef.current) {
      smaSeriesRef.current.setData(ind.sma ? computeSMA(candles, ind.smaPeriod) : []);
    }
    if (vwapSeriesRef.current) {
      vwapSeriesRef.current.setData(ind.vwap ? computeSessionVWAP(candles) : []);
    }
  }, [ind.volume, ind.ema, ind.emaPeriod, ind.sma, ind.smaPeriod, ind.vwap, candlesRev, themeTick]);

  // 4. Sincronizar líneas horizontales de escalera de precios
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

    for (const spec of priceLines) {
      if (!Number.isFinite(spec.price) || spec.price <= 0) continue;
      const lineColor = pal[spec.role];
      const line = series.createPriceLine({
        price: spec.price,
        color: lineColor,
        lineWidth: spec.lineWidth ?? 1,
        lineStyle: (spec.dashed ?? spec.basis !== 'confirmed') ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
        title: spec.title,
      });
      lineRefs.current.push(line);
    }
  }, [priceLines, symbol, interval, themeTick, ind.showLevels]);

  const formattedLive = useMemo(
    () =>
      livePrice !== null
        ? livePrice < 1
          ? livePrice.toPrecision(6)
          : livePrice.toLocaleString(undefined, { maximumFractionDigits: 4 })
        : null,
    [livePrice]
  );

  const wrapperClass = maximized
    ? 'fixed inset-3 z-[420] console-panel flex flex-col overflow-hidden bg-paper-2'
    : fillContainer
      ? 'flex flex-col h-full min-h-0 overflow-hidden bg-paper-2'
      : 'console-panel overflow-hidden';

  return (
    <div className={wrapperClass}>
      {/* Toolbar compacta de 1 sola fila (estilo Binance / Finandy) */}
      <div className="min-h-[34px] px-2.5 py-1 border-b border-rule bg-paper-2 flex items-center justify-between gap-2 overflow-x-auto shrink-0 text-[11px]">
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Temporalidades */}
          <div className="flex items-center gap-0.5 bg-paper-3 p-0.5 rounded-pill border border-rule" role="group" aria-label="Temporalidad">
            {INTERVALS.map((tf) => (
              <button
                key={tf}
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
          </div>

          <span className="h-3.5 w-px bg-rule shrink-0" aria-hidden="true" />

          {/* Indicadores */}
          <div className="flex items-center gap-0.5 bg-paper-3 p-0.5 rounded-pill border border-rule" role="group" aria-label="Indicadores del gráfico">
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
              aria-pressed={ind.vwap}
              onClick={() => updateInd({ vwap: !ind.vwap })}
              title="VWAP de sesión UTC"
              className={`px-1.5 py-0.5 rounded-chip cursor-pointer ${ind.vwap ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'}`}
            >
              VWAP
            </button>
          </div>

          {pickedFlash !== null && (
            <span className="chip chip-accent">
              <Crosshair size={11} aria-hidden="true" />
              Nivel: <span className="measured">{pickedFlash}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onSelectPrice && pickedFlash === null && (
            <span className="hidden 2xl:inline text-[10px] text-muted">
              Clic fija nivel (sin enviar)
            </span>
          )}
          <span
            className={`measured text-[10px] px-1.5 py-0.5 rounded-chip border ${
              stream === 'En vivo'
                ? 'border-rule bg-paper-3 text-cool'
                : 'border-accent bg-accent-soft text-accent'
            }`}
            title={formattedLive ? `Última vela: $${formattedLive}${markPrice ? ` · Mark: ${markPrice}` : ''}` : undefined}
          >
            {stream === 'En vivo' ? '● En vivo' : stream}
          </span>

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
            onClick={() => chartRef.current?.timeScale().fitContent()}
            className="p-1 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer"
            title="Restablecer zoom"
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

      {/* Canvas */}
      <div
        className={`relative w-full bg-paper-3 ${fillContainer || maximized ? 'flex-1 min-h-[220px]' : ''}`}
        style={fillContainer || maximized ? undefined : { height: '380px' }}
      >
        <div ref={containerRef} className="w-full h-full" />

        {loading && (
          <div className="absolute inset-0 bg-paper-3/90 flex items-center justify-center gap-2 text-xs text-muted">
            <Loader2 size={15} className="animate-spin text-cool" aria-hidden="true" />
            <span>Cargando velas de {symbol}…</span>
          </div>
        )}

        {error && !loading && (
          <div className="absolute inset-0 bg-paper-3/95 flex flex-col items-center justify-center gap-3 p-6 text-center">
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

      {/* Escalera compacta de niveles activos (una sola línea desplazable) */}
      {priceLines.length > 0 && ind.showLevels && (
        <div className="px-2.5 py-1 border-t border-rule bg-paper-2 flex items-center gap-1.5 overflow-x-auto text-[11px] shrink-0">
          <span className="text-muted shrink-0" title={`Continua: ${confirmedLabel} · Discontinua: plan/sin verificar`}>
            Niveles:
          </span>
          {priceLines.slice(0, 8).map((l, idx) => {
            const distPct =
              livePrice && livePrice > 0 ? ((l.price - livePrice) / livePrice) * 100 : null;
            return (
              <div
                key={`${l.basis}-${l.title}-${idx}`}
                data-basis={l.basis}
                className={`chip shrink-0 ${ROLE_CHIP[l.role]} ${l.basis === 'confirmed' ? '' : 'border-dashed'}`}
              >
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
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
