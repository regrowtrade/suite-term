'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, ChevronDown, ChevronUp, Eye, EyeOff, Plus, Search, Settings2, X } from 'lucide-react';
import type { IChartApi, ISeriesApi, MouseEventParams, UTCTimestamp } from 'lightweight-charts';
import type { OhlcCandle } from '@/app/lib/chartIndicators';
import { formatPercentage, formatPrice, type NumberLocaleMode } from '@/app/lib/financialFormatters';
import { matchingStudies, studies, studyKeys, toggleStudy, type IndicatorPrefs, type Study } from './chartStudies';

type Controls = {
  prefs: IndicatorPrefs;
  update: (patch: Partial<IndicatorPrefs>) => void;
  vwapLabel: string;
  retry?: () => void;
};

export function IndicatorDialog({ prefs, update, vwapLabel, retry, initial, close }: Controls & {
  initial: Study | null;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState(initial ? studies[initial] : '');
  const matches = matchingStudies(query);
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.querySelector('input')?.select();
  }, []);

  function select(label: string, key: 'emaPeriod' | 'smaPeriod' | 'bollPeriod' | 'bollStd', options: number[]) {
    return <label>{label}
      <select value={prefs[key]} onChange={e => update({ [key]: Number(e.target.value) })}>
        {[...new Set([...options, prefs[key]])].sort((a,b) => a-b).map(n => <option key={n}>{n}</option>)}
      </select>
    </label>;
  }

  return <dialog ref={dialog} className="drawing-settings study-dialog" aria-label="Indicadores" onClose={close}>
    <header>Indicadores
      <button type="button" aria-label="Cerrar indicadores" onClick={() => dialog.current?.close()}><X size={17}/></button>
    </header>
    <label className="study-search"><Search size={16}/>
      <input type="search" placeholder="Buscar indicador" aria-label="Buscar indicador" value={query}
        onChange={e => setQuery(e.target.value)}/>
    </label>
    {!matches.length && <p>Sin resultados. Prueba con EMA, volumen o BB.</p>}
    {matches.map(key => <div className="study-item" key={key}>
      <button type="button" aria-pressed={prefs[key]} onClick={() => update(toggleStudy(prefs, key))}>
        {prefs[key] ? <Check size={16}/> : <Plus size={16}/>} {studies[key]}
      </button>
      {prefs[key] && <div>
        {key === 'ema' && select('Período EMA', 'emaPeriod', [7,9,20,25,50,100,200])}
        {key === 'sma' && select('Período SMA', 'smaPeriod', [7,9,20,25,50,100,200])}
        {key === 'boll' && <>
          {select('Período BB', 'bollPeriod', [10,14,20,25,50,100])}
          {select('Desviación σ', 'bollStd', [1,1.5,2,2.5,3,3.5,4,5])}
        </>}
        {key === 'emaCross' && 'EMA 7 / 25 con señales de cruce'}
        {key === 'vwap' && vwapLabel}
        {key === 'vwap' && retry && <button type="button" onClick={retry}>Reintentar</button>}
        <button type="button" onClick={() => update(toggleStudy(prefs, key, true))}>
          {prefs.hidden.includes(key) ? 'Mostrar' : 'Ocultar'}
        </button>
      </div>}
    </div>)}
  </dialog>;
}

export type LegendSources = {
  chart: IChartApi;
  price: ISeriesApi<'Candlestick'>;
  lines: Record<Study, (ISeriesApi<'Line'> | ISeriesApi<'Histogram'>)[]>;
};

type Reading = {
  ohlc: number[];
  values: Partial<Record<Study, { value: number; color: string }[]>>;
};

export function ChartLegend({ sources, candles, symbol, interval, mode, tickSize, prefs, update, configure, vwapLabel, retry }: Controls & {
  sources: RefObject<LegendSources | null>;
  candles: RefObject<OhlcCandle[]>;
  symbol: string;
  interval: string;
  mode: NumberLocaleMode;
  tickSize: string | null;
  configure: (key: Study) => void;
}) {
  const [reading, setReading] = useState<Reading>({ ohlc: [], values: {} });
  const [compact, setCompact] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const source = sources.current;
    if (!source) return;
    const { chart, price, lines } = source;
    const resize = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setCompact(width < 480 || height < 300);
    });
    const element = chart.chartElement();
    resize.observe(element);
    let hovered: number | null = null;
    let frame = 0;
    function read() {
      frame = 0;
      const time = hovered ?? candles.current.at(-1)?.time;
      if (!time) return;
      const index = chart.timeScale().timeToIndex(time as UTCTimestamp);
      if (index == null) return;
      const bar = price.dataByIndex(index);
      if (!bar || !('open' in bar)) return;
      const values: Reading['values'] = {};
      for (const key of studyKeys) {
        values[key] = lines[key].flatMap(line => {
          const data = line.dataByIndex(index);
          if (!data || !('value' in data) || typeof data.value !== 'number') return [];
          const color = 'color' in data && typeof data.color === 'string' ? data.color : line.options().color;
          return [{ value: data.value, color }];
        });
      }
      setReading({ ohlc: [bar.open, bar.high, bar.low, bar.close], values });
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(read); };
    const move = (event: MouseEventParams) => {
      const time = typeof event.time === 'number' ? event.time : null;
      if (hovered !== time) { hovered = time; schedule(); }
    };
    chart.subscribeCrosshairMove(move);
    const all = [price, ...Object.values(lines).flat()];
    all.forEach(line => line.subscribeDataChanged(schedule));
    schedule();
    return () => {
      resize.disconnect();
      cancelAnimationFrame(frame);
      if (!element.isConnected) return;
      chart.unsubscribeCrosshairMove(move);
      all.forEach(line => line.unsubscribeDataChanged(schedule));
    };
  }, [sources, candles]);

  const names = {
    vwap: vwapLabel, ema: `EMA ${prefs.emaPeriod}`, sma: `SMA ${prefs.smaPeriod}`,
    emaCross: 'EMA Cross 7 25', boll: `BB ${prefs.bollPeriod} ${prefs.bollStd} SMA`, volume: 'Vol',
  };
  const fmt = (price: number) => formatPrice(price, { mode, tickSize });
  const { ohlc, values } = reading;
  const active = studyKeys.filter(key => prefs[key]);
  const collapsed = prefs.collapsed || (compact && !expanded);
  const rising = ohlc[3] >= ohlc[0];
  return <div className="chart-legend">
    <div className="legend-header">
      <strong>{symbol} · {interval} · Binance</strong>
      {!!ohlc.length && <span className={rising ? 'text-ok' : 'text-bad'}>
        {ohlc.map((n,i) => <span key={i}><i>{'OHLC'[i]}</i>{fmt(n)}</span>)}
        <span>{formatPercentage((ohlc[3]/ohlc[0]-1)*100, { digits: 2, signed: true, mode })}</span>
      </span>}
    </div>
    {!collapsed && active.map(key => {
      const hidden = prefs.hidden.includes(key);
      return <div className="legend-study" key={key} data-hidden={hidden}>
        <button type="button" title={`${hidden ? 'Mostrar' : 'Ocultar'} ${studies[key]}`}
          onClick={() => update(toggleStudy(prefs, key, true))}>
          {names[key]} {hidden ? <EyeOff size={13}/> : <Eye className="legend-action" size={13}/>}
        </button>
        <button type="button" className="legend-action" aria-label={`Configurar ${studies[key]}`} onClick={() => configure(key)}><Settings2 size={14}/></button>
        <button type="button" className="legend-action" aria-label={`Quitar ${studies[key]}`} onClick={() => update(toggleStudy(prefs, key))}><X size={14}/></button>
        {!hidden && values[key]?.map(({ value, color },i) => <span style={{ color }} key={i}>
          {key === 'volume' ? value.toLocaleString(mode === 'es' ? 'es-ES' : 'en-US', { notation: 'compact' }) : fmt(value)}
        </span>)}
        {!hidden && key === 'vwap' && retry && <button type="button" onClick={retry}>Reintentar</button>}
      </div>;
    })}
    {!!active.length && <button type="button" className="legend-toggle" aria-expanded={!collapsed}
      aria-label="Leyenda de indicadores" onClick={() => {
        setExpanded(collapsed);
        update({ collapsed: !collapsed });
      }}>
      {collapsed ? <><ChevronDown size={13}/>{active.length}</> : <ChevronUp size={13}/>}
    </button>}
  </div>;
}
