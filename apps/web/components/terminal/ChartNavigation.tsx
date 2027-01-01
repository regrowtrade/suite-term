'use client';

import { useEffect, useState, type RefObject } from 'react';
import { ChevronsRight, Minus, Plus } from 'lucide-react';
import { PriceScaleMode, TickMarkType, type IChartApi, type ISeriesApi, type Time } from 'lightweight-charts';

const ZONE_KEY = 'regrow.terminal.chartTimeZone';

function useLocalClock() {
  try { return localStorage.getItem(ZONE_KEY) !== 'UTC'; }
  catch { return true; }
}

export function ChartNavigation({ chartRef, seriesRef, remaining, live, center, ready }: {
  chartRef: RefObject<IChartApi | null>;
  seriesRef: RefObject<ISeriesApi<'Candlestick'> | null>;
  remaining: string;
  live: string | null;
  center: () => void;
  ready: boolean;
}) {
  const [local, setLocal] = useState(useLocalClock);
  const [mode, setMode] = useState(PriceScaleMode.Normal);
  const [auto, setAuto] = useState(true);

  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!ready || !chart || !series) return;
    let previous: boolean | undefined;
    const sync = {
      updateAllViews() {
        const next = chart.priceScale('right').options().autoScale;
        if (next !== previous) { previous = next; setAuto(next); }
      },
    };
    series.attachPrimitive(sync);
    const element = chart.chartElement();
    return () => { if (element.isConnected) series.detachPrimitive(sync); };
  }, [chartRef, seriesRef, ready]);

  useEffect(() => {
    if (!ready) return;
    const timeZone = local ? undefined : 'UTC';
    const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('es-ES', { timeZone, ...options });
    const clock = { hour: '2-digit', minute: '2-digit' } as const;
    const full = format({ ...clock, year: '2-digit', month: 'short', day: '2-digit' });
    const labels = {
      [TickMarkType.Year]: format({ year: 'numeric' }),
      [TickMarkType.Month]: format({ month: 'short' }),
      [TickMarkType.DayOfMonth]: format({ day: '2-digit', month: 'short' }),
      [TickMarkType.Time]: format(clock),
      [TickMarkType.TimeWithSeconds]: format({ ...clock, second: '2-digit' }),
    };
    chartRef.current?.applyOptions({
      localization: { timeFormatter: (time: Time) => typeof time === 'number' ? full.format(time * 1000) : '' },
      timeScale: { tickMarkFormatter: (time: Time, type: TickMarkType) => typeof time === 'number' ? labels[type].format(time * 1000) : null },
    });
  }, [chartRef, local, ready]);

  function zoom(factor: number) {
    const scale = chartRef.current?.timeScale();
    const range = scale?.getVisibleLogicalRange();
    if (!scale || !range) return;
    const middle = (range.to + range.from) / 2;
    const half = Math.max(3, (range.to - range.from) * factor / 2);
    scale.setVisibleLogicalRange({ from: middle - half, to: middle + half });
  }

  function toggle(next: PriceScaleMode) {
    const value = mode === next ? PriceScaleMode.Normal : next;
    chartRef.current?.priceScale('right').applyOptions({ mode: value, autoScale: true });
    setMode(value);
  }

  return <div className="chart-navigation" role="group" aria-label="Navegación del gráfico">
    <button type="button" aria-label="Alejar" onClick={() => zoom(1.25)}><Minus size={14}/></button>
    <button type="button" aria-label="Acercar" onClick={() => zoom(0.8)}><Plus size={14}/></button>
    <button type="button" aria-label="Volver a la última vela" title="Volver a la última vela" onClick={center}><ChevronsRight size={16}/></button>
    <span>{live} · {remaining}</span>
    <button type="button" title="Alternar hora local y UTC" onClick={() => {
      try { localStorage.setItem(ZONE_KEY, local ? 'UTC' : 'local'); } catch { /* Solo esta sesión. */ }
      setLocal(!local);
    }}>{local ? 'Local' : 'UTC'}</button>
    <button type="button" aria-label="Escala porcentual" aria-pressed={mode === PriceScaleMode.Percentage}
      onClick={() => toggle(PriceScaleMode.Percentage)}>%</button>
    <button type="button" aria-label="Escala logarítmica" aria-pressed={mode === PriceScaleMode.Logarithmic}
      onClick={() => toggle(PriceScaleMode.Logarithmic)}>log</button>
    <button type="button" aria-label="Escala automática" aria-pressed={auto} disabled={mode === PriceScaleMode.Percentage}
      onClick={() => chartRef.current?.priceScale('right').setAutoScale(!auto)}>auto</button>
  </div>;
}
