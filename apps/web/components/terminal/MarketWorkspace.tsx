'use client';

import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Search, CandlestickChart, RefreshCw, Keyboard } from 'lucide-react';
import { engineApi, EngineSnapshot, SymbolInfo } from '@/app/lib/engineClient';
import { quoteAgeSeconds, quoteIsFresh, type useMarketQuotes } from '@/app/hooks/useMarketQuotes';
import { shortcutBlocked } from './shortcuts';
import { amount } from './EntrySummary';

const SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;

interface MarketWorkspaceProps {
  symbol: string;
  engineOnline: boolean;
  snapshot: EngineSnapshot | null;
  clock: number;
  ticker: { symbol: string; price: number; time: number } | null;
  livePrice: number | null;
  quotesState: ReturnType<typeof useMarketQuotes>;
  onApplySymbol: (symbol: string) => void;
  showChart: boolean;
  onToggleChart: () => void;
  onOpenShortcuts: () => void;
}

function formatQuotePrice(price: number): string {
  return price < 1
    ? price.toPrecision(6)
    : price.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

export function MarketWorkspace({
  symbol, engineOnline, snapshot, clock, ticker, livePrice, quotesState,
  onApplySymbol, showChart, onToggleChart, onOpenShortcuts,
}: MarketWorkspaceProps) {
  const [input, setInput] = useState(symbol);
  const [lastSymbol, setLastSymbol] = useState(symbol);
  const [catalog, setCatalog] = useState<SymbolInfo[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  if (lastSymbol !== symbol) {
    setLastSymbol(symbol);
    setInput(symbol);
    setInputError(null);
  }

  useEffect(() => {
    if (!engineOnline) return;
    let active = true;
    engineApi.getSymbols()
      .then((res) => {
        if (!active) return;
        if (res && Array.isArray(res.symbols)) {
          const items = res.symbols.filter((item): item is SymbolInfo =>
            !!item && typeof item.symbol === 'string' && item.symbol.endsWith('USDT'));
          if (items.length) {
            setCatalog(items);
            setCatalogError(false);
          } else {
            setCatalog(null);
            setCatalogError(true);
          }
        } else {
          setCatalog(null);
          setCatalogError(true);
        }
      })
      .catch(() => {
        if (!active) return;
        setCatalog(null);
        setCatalogError(true);
      });
    return () => {
      active = false;
    };
  }, [engineOnline]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || shortcutBlocked(event)) return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const { watchSymbols, loading: refreshingTicker, refresh: onRefreshTicker } = quotesState;
  const verifiedTelemetry = engineOnline && snapshot?.fresh && snapshot.as_of
    && clock > 0 && Math.abs(clock - snapshot.as_of) < 12000;
  const openPositionsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of snapshot?.positions || []) {
      if (p.long || p.short) map.set(p.symbol, p.unrealizedProfit);
    }
    return map;
  }, [snapshot]);

  const age = ticker?.symbol === symbol && clock && ticker.time <= clock + 1500
    ? Math.max(0, Math.floor((clock - ticker.time) / 1000))
    : null;

  const query = input.trim().toUpperCase();
  const suggestions = useMemo(() => {
    if (!catalog || !query || query === symbol) return [];
    return catalog
      .filter((item) => item.symbol.includes(query) && item.symbol !== symbol)
      .slice(0, 8);
  }, [catalog, query, symbol]);

  const choose = (raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean) {
      setInputError('Escribe un símbolo para abrir el par.');
      return;
    }
    const normalized = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    if (!SYMBOL_RE.test(normalized)) {
      setInputError('Símbolo inválido. Usa un contrato USDT, por ejemplo BTCUSDT.');
      return;
    }
    if (catalog && !catalog.some((item) => item.symbol === normalized)) {
      setInputError('Par no disponible en el catálogo de Binance Futures.');
      return;
    }
    setInput(normalized);
    setInputError(null);
    if (normalized !== symbol) onApplySymbol(normalized);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    choose(input);
  };

  const anyFreshQuote = !quotesState.error
    && watchSymbols.some((item) => quoteIsFresh(quotesState.quotes[item], clock));
  const quoteAsOfAge = quotesState.asOf && clock
    ? Math.max(0, Math.floor((clock - quotesState.asOf) / 1000))
    : null;

  return (
    <section className="console-panel" aria-label="Mercado seleccionado">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
        <form onSubmit={submit} className="flex flex-wrap items-center gap-1.5" noValidate>
          <div className="relative">
            <Search size={14} aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
            <input
              ref={inputRef}
              aria-label="Buscar símbolo"
              aria-invalid={inputError ? true : undefined}
              value={input}
              onChange={(event) => {
                setInput(event.target.value.toUpperCase());
                setInputError(null);
              }}
              className="console-input measured pl-7 pr-1 w-32"
              placeholder="BTCUSDT"
              autoComplete="off"
            />
          </div>
          <button type="submit" className="btn-quiet">Abrir par</button>
          <span className="text-[11px] text-muted" title="Catálogo de contratos USDT disponibles en Binance Futures">
            {catalog ? `${catalog.length} pares USDT` : catalogError ? 'Catálogo sin verificar' : 'Cargando catálogo…'}
          </span>
        </form>
        <div className="order-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:order-none">
          <span className={livePrice ? 'text-ink' : 'text-accent'}>
            Último: <span className="measured text-base">{ticker?.symbol === symbol ? ticker.price : '—'}</span>
            {' '}({age === null ? 'sin datos' : `${age} s`}){!livePrice && ' / Entrada bloqueada'}
          </span>
          {verifiedTelemetry && snapshot?.positions.find((p) => p.symbol === symbol)?.markPrice != null && (
            <span className="text-muted">{snapshot.dry_run ? 'Referencia simulada' : 'Mark'}: <span className="measured text-ink">
              {snapshot.positions.find((p) => p.symbol === symbol)?.markPrice}</span>{' '}
              {engineOnline && snapshot.fresh && snapshot.as_of && clock
                ? `(${Math.max(0, Math.floor((clock - snapshot.as_of) / 1000))} s)` : 'sin verificar'}
            </span>
          )}
          {!showChart && engineOnline && (
            <button
              type="button"
              className="p-1.5 cursor-pointer text-muted hover:text-ink"
              aria-label="Actualizar precio actual"
              disabled={refreshingTicker}
              onClick={onRefreshTicker}
            >
              <RefreshCw size={13} className={refreshingTicker ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleChart}
            aria-pressed={showChart}
            aria-label={showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'}
            className="btn-quiet"
          >
            <CandlestickChart size={15} aria-hidden="true" />
            <span className="hidden sm:inline">{showChart ? 'Ocultar gráfico' : 'Mostrar gráfico'}</span>
          </button>
          <button
            type="button"
            onClick={onOpenShortcuts}
            aria-label="Atajos de teclado"
            className="btn-quiet"
          >
            <Keyboard size={15} aria-hidden="true" />
            <span className="hidden lg:inline">Atajos</span>
          </button>
        </div>
      </div>

      {inputError && (
        <p role="alert" className="border-t border-rule px-3 py-2 text-xs text-bad">{inputError}</p>
      )}

      {suggestions.length > 0 && (
        <div className="flex flex-wrap gap-1 border-t border-rule px-3 py-1.5" aria-label="Sugerencias de símbolos">
          {suggestions.map((item) => (
            <button
              type="button"
              key={item.symbol}
              onClick={() => choose(item.symbol)}
              className="btn-quiet min-h-7 px-2 py-0.5 text-xs measured"
            >
              {item.symbol}
            </button>
          ))}
        </div>
      )}

      <div className="flex overflow-x-auto gap-1 border-t border-rule px-2 py-1" aria-label="Acceso rápido a símbolos">
        {watchSymbols.map((item) => {
          const base = item.replace(/USDT$/, '');
          const quote = quotesState.quotes[item];
          const fresh = !quotesState.error && quoteIsFresh(quote, clock);
          const quoteAge = quoteAgeSeconds(quote, clock);
          const pnl = verifiedTelemetry ? openPositionsMap.get(item) : null;
          const priceText = fresh && quote ? formatQuotePrice(quote.price) : '—';
          const ageText = fresh && quoteAge !== null ? `${quoteAge} s`
            : quote || quotesState.missing.includes(item) ? 'sin verificar' : 'sin datos';
          const label = [
            base,
            fresh && quote ? `precio ${priceText}, actualizado hace ${quoteAge ?? '?'} s` : `cotización ${ageText}`,
            pnl != null ? `PnL ${amount(pnl, 2)}` : '',
          ].filter(Boolean).join(', ');
          return (
            <button
              type="button"
              key={item}
              data-symbol={item}
              aria-pressed={item === symbol}
              aria-label={label}
              title={label}
              onClick={() => {
                setInput(item);
                setInputError(null);
                onApplySymbol(item);
              }}
              className="px-2.5 min-h-8 shrink-0 whitespace-nowrap rounded-chip text-xs border border-transparent flex items-center gap-1.5 cursor-pointer text-muted hover:text-ink hover:border-rule-2 aria-pressed:bg-cool-soft aria-pressed:text-cool"
            >
              <span className="measured">{base}</span>
              <span className={`measured text-[11px] ${fresh ? 'text-ink-2' : 'text-muted'}`}>{priceText}</span>
              <span className={`measured text-[10px] ${fresh ? 'text-muted' : 'text-accent'}`}>{ageText}</span>
              {pnl != null && (
                <span className={`measured ${pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : ''}`}>
                  {amount(pnl, 2)}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap justify-between gap-1 border-t border-rule px-3 py-1.5 text-[11px] text-muted">
        <p>
        {quotesState.error
          ? 'Cotizaciones del mercado sin verificar. La entrada permanece bloqueada hasta confirmar precio.'
          : `${anyFreshQuote ? 'Cotizaciones verificadas' : quotesState.loading ? 'Consultando cotizaciones…' : 'Cotizaciones sin confirmar'}${quoteAsOfAge !== null ? ` · última lectura hace ${quoteAsOfAge} s` : ''}`}
        </p>
        {snapshot?.display_reads && <details className="open:w-full">
          <summary className="cursor-pointer text-ink-2">Diagnóstico de lecturas</summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {(['quotes', 'orders'] as const).map(key => {
              const item = snapshot.display_reads![key];
              return <div key={key} className="console-well px-3 py-2">
                <p className="text-xs text-ink">{key === 'quotes' ? 'Cotizaciones' : 'Órdenes'} · {item.loads} {item.loads === 1 ? 'consulta' : 'consultas'}</p>
                <p className="measured mt-1">{item.hits} en caché · {item.joined} agrupadas · {item.pending} en curso · {item.failures} fallidas</p>
              </div>;
            })}
          </div>
          <p className="mt-2">Totales del motor desde el arranque. Cada consulta de órdenes agrupa cuatro lecturas. Las verificaciones de ejecución son independientes.</p>
        </details>}
      </div>
    </section>
  );
}
