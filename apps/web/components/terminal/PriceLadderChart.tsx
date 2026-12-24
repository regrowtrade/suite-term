'use client';
import { usePageVisible } from '@/app/hooks/usePanelRead';

import { useEffect, useRef, useState } from 'react';
import {
  createChart,
  CandlestickSeries,
  ColorType,
  LineStyle,
  IChartApi,
  ISeriesApi,
  IPriceLine,
  UTCTimestamp,
} from 'lightweight-charts';
import { engineApi } from '@/app/lib/engineClient';
import { Loader2, RefreshCw, Maximize2, Minimize2, Crosshair } from 'lucide-react';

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
  confirmedLabel?: string;
  onLastPrice?: (symbol: string, price: number, time: number) => void;
  onSelectPrice?: (price: number) => void;
}

const INTERVALS = ['1m', '5m', '15m', '1h', '4h'] as const;

function resolveTokenColor(varName: string): string {
  if (typeof window === 'undefined') return 'rgb(20, 24, 30)';
  const probe = document.createElement('span');
  probe.style.color = `var(${varName})`;
  probe.style.position = 'fixed';
  probe.style.visibility = 'hidden';
  document.body.appendChild(probe);
  const raw = getComputedStyle(probe).color;
  probe.remove();

  // Lightweight Charts only parses rgb()/rgba()/#hex, not oklch().
  // Render a 1x1 canvas pixel so the browser converts OKLCH to sRGB cleanly.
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
  };
}

const ROLE_CHIP: Record<PriceLineRole, string> = {
  ok: 'chip-ok',
  bad: 'chip-bad',
  accent: 'chip-accent',
  cool: 'chip-cool',
  muted: '',
};

export function PriceLadderChart({
  symbol,
  priceLines,
  confirmedLabel = 'Binance',
  onLastPrice,
  onSelectPrice,
}: PriceLadderChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const lineRefs = useRef<IPriceLine[]>([]);
  const paletteRef = useRef<ReturnType<typeof readChartPalette> | null>(null);
  const onLastPriceRef = useRef(onLastPrice);
  const onSelectPriceRef = useRef(onSelectPrice);

  const [interval, setInterval] = useState<(typeof INTERVALS)[number]>('15m');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [pickedFlash, setPickedFlash] = useState<number | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  const [stream, setStream] = useState('Conectando');

  const chartHeight = expanded ? 540 : 400;

  useEffect(() => {
    onLastPriceRef.current = onLastPrice;
  }, [onLastPrice]);

  useEffect(() => {
    onSelectPriceRef.current = onSelectPrice;
  }, [onSelectPrice]);

  // 1. Inicializar instancia de TradingView Lightweight Charts desde tokens Console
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
      width: containerRef.current.clientWidth,
      height: 400,
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: pal.ok,
      downColor: pal.bad,
      borderVisible: false,
      wickUpColor: pal.ok,
      wickDownColor: pal.bad,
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

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          chart.applyOptions({ width: entry.contentRect.width });
        }
      }
    });
    resizeObserver.observe(containerRef.current);

    // Re-theme chart canvas live when user toggles Dark <-> Light mode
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
    };
  }, []);

  useEffect(() => {
    chartRef.current?.applyOptions({ height: chartHeight });
  }, [chartHeight]);

  useEffect(() => {
    if (pickedFlash === null) return;
    const t = setTimeout(() => setPickedFlash(null), 2600);
    return () => clearTimeout(t);
  }, [pickedFlash]);

  // 2. Cargar velas históricas + conectar WebSocket público de Binance Futures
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
        const res = await engineApi.getKlines(symbol, interval, 220);
        if (!active || !seriesRef.current) return;
        if (res.symbol !== symbol || res.interval !== interval || !res.candles.length) throw new Error('Histórico sin verificar');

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
            if (bar.time < lastBar || !Object.values(bar).every(v => Number.isFinite(v) && v > 0)
                || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) return;
            if (bar.time > lastBar + barSeconds) return reconnect();
            lastBar = bar.time;
            lastExchangeTime = msg.E;
            lastEvent = Date.now();
            delay = 1000;
            setStream('En vivo');
            seriesRef.current.update(bar);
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

  // 3. Sincronizar líneas horizontales de escalera de precios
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
  }, [priceLines, symbol, interval, themeTick]);

  const formattedLive =
    livePrice !== null
      ? livePrice < 1
        ? livePrice.toPrecision(6)
        : livePrice.toLocaleString(undefined, { maximumFractionDigits: 4 })
      : null;

  return (
    <div className="console-panel overflow-hidden">
      {/* Toolbar */}
      <div className="px-4 py-3 border-b border-rule bg-paper-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <h2 className="measured text-base text-ink">{symbol}</h2>
          <span className={stream === 'En vivo' ? 'text-xs text-cool' : 'text-xs text-accent'}>Velas: {stream}</span>
          {formattedLive && stream === 'En vivo' && (
            <span className="measured text-sm text-ok bg-ok-soft border border-ok px-2 py-0.5 rounded-chip">
              ${formattedLive}
            </span>
          )}
          {pickedFlash !== null ? (
            <span className="chip chip-accent">
              <Crosshair size={11} aria-hidden="true" />
              Precio fijado: <span className="measured">{pickedFlash}</span>
            </span>
          ) : (
            onSelectPrice && (
              <span className="hidden lg:inline text-xs text-muted">
                Clic en el gráfico para fijar un nivel
              </span>
            )
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-1 bg-paper-3 p-1 rounded-pill border border-rule">
            {INTERVALS.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => setInterval(tf)}
                className={`px-2 py-0.5 rounded-chip text-xs measured transition-colors cursor-pointer border ${
                  interval === tf
                    ? 'bg-cool-soft border-cool text-cool'
                    : 'border-transparent text-muted hover:text-ink'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink hover:border-rule-2 transition-colors cursor-pointer"
            title="Recargar velas"
            aria-label="Recargar velas"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            className="p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink hover:border-rule-2 transition-colors cursor-pointer"
            title={expanded ? 'Tamaño estándar' : 'Expandir gráfico'}
            aria-label={expanded ? 'Reducir gráfico' : 'Expandir gráfico'}
          >
            {expanded ? (
              <Minimize2 size={13} aria-hidden="true" />
            ) : (
              <Maximize2 size={13} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Canvas */}
      <div className="relative w-full bg-paper-3" style={{ height: `${chartHeight}px` }}>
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

      {/* Escalera de niveles activos */}
      {priceLines.length > 0 && (
        <div className="px-4 py-2.5 border-t border-rule bg-paper-2 space-y-2 text-xs">
          <p className="text-[11px] text-muted">
            Línea continua: confirmado en {confirmedLabel} · Discontinua: plan o dato sin verificar.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {priceLines.map((l, idx) => {
              const distPct =
                livePrice && livePrice > 0 ? ((l.price - livePrice) / livePrice) * 100 : null;
              return (
                <div
                  key={`${l.basis}-${l.title}-${idx}`}
                  data-basis={l.basis}
                  className={`chip ${ROLE_CHIP[l.role]} ${l.basis === 'confirmed' ? '' : 'border-dashed'}`}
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
        </div>
      )}
    </div>
  );
}
