'use client';

import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Search, Star, ArrowUp, ArrowDown, Radar, RefreshCw, Plus, Zap, TrendingUp, TrendingDown } from 'lucide-react';
import { engineApi, EngineSnapshot, MarketAlertItem, SymbolInfo } from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { quoteAgeSeconds, quoteIsFresh, type useMarketQuotes } from '@/app/hooks/useMarketQuotes';
import { shortcutBlocked } from './shortcuts';
import { amount } from './EntrySummary';
import { formatPrice, useNumberLocale } from '@/app/lib/financialFormatters';

const SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;
const LISTS_STORAGE_KEY = 'regrow.terminal.watchlists.v1';
const FAVORITES_STORAGE_KEY = 'regrow.terminal.favorites.v1';

interface CustomList {
  id: string;
  name: string;
  symbols: string[];
}

const DEFAULT_LISTS: CustomList[] = [
  { id: 'core', name: 'Principal', symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'] },
];

function readFavorites(): string[] {
  if (typeof window === 'undefined') return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  }
}

function readLists(): CustomList[] {
  if (typeof window === 'undefined') return DEFAULT_LISTS;
  try {
    const raw = window.localStorage.getItem(LISTS_STORAGE_KEY);
    if (!raw) return DEFAULT_LISTS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.length) return DEFAULT_LISTS;
    return parsed.filter(
      (item): item is CustomList =>
        item && typeof item.id === 'string' && typeof item.name === 'string' && Array.isArray(item.symbols)
    );
  } catch {
    return DEFAULT_LISTS;
  }
}

interface MarketWorkspaceProps {
  symbol: string;
  engineOnline: boolean;
  snapshot: EngineSnapshot | null;
  clock: number;
  quotesState: ReturnType<typeof useMarketQuotes>;
  onApplySymbol: (symbol: string) => void;
  onCustomSymbolsChange?: (symbols: string[]) => void;
}

function formatQuotePrice(price: number, tickSize?: string | null): string {
  return formatPrice(price, { tickSize });
}

function formatCompactVol(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1e9) return `$${(num / 1e9).toFixed(1)}B`;
  if (num >= 1e8) return `$${Math.round(num / 1e6)}M`;
  if (num >= 1e6) return `$${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `$${Math.round(num / 1e3)}K`;
  return `$${Math.round(num)}`;
}

function formatAlertBadge(alertType: string): { label: string; isPump: boolean; isFast: boolean } {
  const isPump = alertType.includes('PUMP');
  const isFast = alertType.includes('FAST');
  if (alertType === 'PUMP_FAST') return { label: 'Pump Fast', isPump: true, isFast: true };
  if (alertType === 'DUMP_FAST') return { label: 'Dump Fast', isPump: false, isFast: true };
  if (alertType === 'FAST_PUMP_2M') return { label: 'Fast 2m', isPump: true, isFast: true };
  if (alertType === 'FAST_DUMP_2M') return { label: 'Fast 2m', isPump: false, isFast: true };
  if (alertType === 'PUMP_30M') return { label: 'Pump 30m', isPump: true, isFast: false };
  if (alertType === 'DUMP_30M') return { label: 'Dump 30m', isPump: false, isFast: false };
  return { label: alertType.replace(/_/g, ' '), isPump, isFast };
}

function formatAlertTime(alert: MarketAlertItem): string {
  const parsed = new Date(alert.created_at);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return alert.vet_bucket.replace(/:00/g, '').replace(/\s+/g, '');
}

export function MarketWorkspace({
  symbol, engineOnline, snapshot, clock, quotesState, onApplySymbol, onCustomSymbolsChange,
}: MarketWorkspaceProps) {
  useNumberLocale();
  const { radarAlerts, refreshRadar } = useEngine();
  const [input, setInput] = useState('');
  const [catalog, setCatalog] = useState<SymbolInfo[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'favorites' | 'radar'>('list');
  const [radarFilter, setRadarFilter] = useState<'ALL' | 'PUMP' | 'DUMP' | 'FAST'>('ALL');
  const [favorites, setFavorites] = useState<string[]>(() => readFavorites());
  const [lists, setLists] = useState<CustomList[]>(() => readLists());
  const [activeListId, setActiveListId] = useState<string>(() => readLists()[0]?.id ?? 'core');
  const [newListName, setNewListName] = useState('');
  const [creatingList, setCreatingList] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const activeList = useMemo(
    () => lists.find((l) => l.id === activeListId) ?? lists[0] ?? DEFAULT_LISTS[0],
    [lists, activeListId]
  );

  useEffect(() => {
    onCustomSymbolsChange?.(Array.from(new Set([...favorites, ...activeList.symbols])));
  }, [favorites, activeList, onCustomSymbolsChange]);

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

  const persistFavorites = (next: string[]) => {
    setFavorites(next);
    try {
      window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const persistLists = (next: CustomList[]) => {
    setLists(next);
    try {
      window.localStorage.setItem(LISTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const toggleFavorite = (sym: string) => {
    if (favorites.includes(sym)) {
      persistFavorites(favorites.filter((item) => item !== sym));
    } else {
      persistFavorites([...favorites, sym]);
    }
  };

  const moveSymbol = (sym: string, delta: -1 | 1) => {
    if (viewMode === 'favorites') {
      const idx = favorites.indexOf(sym);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= favorites.length) return;
      const next = [...favorites];
      [next[idx], next[target]] = [next[target], next[idx]];
      persistFavorites(next);
      return;
    }
    const list = activeList;
    const base = Array.from(new Set([...list.symbols, ...quotesState.watchSymbols]));
    const idx = base.indexOf(sym);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= base.length) return;
    const nextSymbols = [...base];
    [nextSymbols[idx], nextSymbols[target]] = [nextSymbols[target], nextSymbols[idx]];
    persistLists(lists.map((l) => (l.id === list.id ? { ...l, symbols: nextSymbols } : l)));
  };

  const addSymbolToActiveList = (sym: string) => {
    if (activeList.symbols.includes(sym)) return;
    persistLists(lists.map((l) => (l.id === activeList.id ? { ...l, symbols: [sym, ...l.symbols] } : l)));
  };

  const createList = () => {
    const clean = newListName.trim().slice(0, 20);
    if (!clean) return;
    const id = `list-${Date.now()}`;
    const next = [...lists, { id, name: clean, symbols: [symbol] }];
    persistLists(next);
    setActiveListId(id);
    setNewListName('');
    setCreatingList(false);
  };

  const verifiedTelemetry = engineOnline && snapshot?.fresh && snapshot.as_of
    && clock > 0 && Math.abs(clock - snapshot.as_of) < 12000;

  const positionMap = useMemo(() => {
    const map = new Map<string, { pnl: number; label: string; tone: string }>();
    for (const p of snapshot?.positions || []) {
      if (p.long && p.short) {
        map.set(p.symbol, { pnl: p.unrealizedProfit, label: 'L+S', tone: 'chip-accent' });
      } else if (p.long) {
        map.set(p.symbol, { pnl: p.unrealizedProfit, label: 'LONG', tone: 'chip-ok' });
      } else if (p.short) {
        map.set(p.symbol, { pnl: p.unrealizedProfit, label: 'SHORT', tone: 'chip-bad' });
      }
    }
    return map;
  }, [snapshot]);

  const query = input.trim().toUpperCase();
  const suggestions = useMemo(() => {
    if (!catalog || !query) return [];
    return catalog
      .filter((item) => item.symbol.includes(query))
      .slice(0, 8);
  }, [catalog, query]);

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
    setInput('');
    setInputError(null);
    addSymbolToActiveList(normalized);
    if (normalized !== symbol) onApplySymbol(normalized);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    choose(input);
  };

  const displayedSymbols = useMemo(() => {
    const base = viewMode === 'favorites'
      ? favorites
      : Array.from(new Set([...activeList.symbols, ...quotesState.watchSymbols]));
    if (!query) return base;
    return base.filter((item) => item.includes(query));
  }, [viewMode, favorites, activeList, quotesState.watchSymbols, query]);

  const uniqueRadarCount = useMemo(
    () => new Set(radarAlerts.map((a) => a.symbol)).size,
    [radarAlerts]
  );

  const groupedRadarAlerts = useMemo(() => {
    const filtered = radarFilter === 'PUMP'
      ? radarAlerts.filter((a) => a.alert_type.includes('PUMP'))
      : radarFilter === 'DUMP'
        ? radarAlerts.filter((a) => a.alert_type.includes('DUMP'))
        : radarFilter === 'FAST'
          ? radarAlerts.filter((a) => a.alert_type.includes('FAST'))
          : radarAlerts;

    const bySymbol = new Map<string, { alert: MarketAlertItem; count: number; ts: number }>();
    for (const item of filtered) {
      const parsed = Date.parse(item.created_at);
      const ts = Number.isNaN(parsed) ? 0 : parsed;
      const existing = bySymbol.get(item.symbol);
      if (!existing) {
        bySymbol.set(item.symbol, { alert: item, count: 1, ts });
      } else {
        existing.count += 1;
        if (ts > existing.ts) {
          existing.alert = item;
          existing.ts = ts;
        }
      }
    }

    return Array.from(bySymbol.values()).sort((a, b) => b.ts - a.ts);
  }, [radarAlerts, radarFilter]);

  const anyFreshQuote = !quotesState.error
    && quotesState.watchSymbols.some((item) => quoteIsFresh(quotesState.quotes[item], clock));
  const quoteAsOfAge = quotesState.asOf && clock
    ? Math.max(0, Math.floor((clock - quotesState.asOf) / 1000))
    : null;

  return (
    <section className="watchlist-pane flex flex-col h-full min-h-0 bg-paper-2" aria-label="Watchlist y mercado">
      <div className="px-2.5 py-2 border-b border-rule flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 rounded-pill border border-rule bg-paper-3 p-0.5 text-[11px]" role="tablist" aria-label="Vista de watchlist">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'list'}
            onClick={() => setViewMode('list')}
            className={`px-2 py-0.5 rounded-chip font-medium cursor-pointer ${
              viewMode === 'list' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Listas
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'favorites'}
            onClick={() => setViewMode('favorites')}
            className={`px-2 py-0.5 rounded-chip font-medium cursor-pointer ${
              viewMode === 'favorites' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Fav ({favorites.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'radar'}
            onClick={() => setViewMode('radar')}
            className={`px-2 py-0.5 rounded-chip font-medium cursor-pointer inline-flex items-center gap-1 ${
              viewMode === 'radar' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            <Radar size={11} aria-hidden="true" />
            Radar ({uniqueRadarCount})
          </button>
        </div>
        <button
          type="button"
          className="p-1 text-muted hover:text-ink cursor-pointer"
          aria-label="Actualizar precio actual"
          disabled={quotesState.loading || !engineOnline}
          onClick={() => {
            quotesState.refresh();
            if (viewMode === 'radar') void refreshRadar();
          }}
        >
          <RefreshCw size={12} className={quotesState.loading ? 'animate-spin' : ''} aria-hidden="true" />
        </button>
      </div>

      {viewMode === 'radar' ? (
        <div className="px-2 py-1.5 border-b border-rule flex items-center justify-between gap-1 shrink-0 bg-paper-2">
          <div className="flex items-center gap-1 min-w-0" role="group" aria-label="Filtrar alertas del radar">
            {([
              { id: 'ALL', label: 'Todas' },
              { id: 'PUMP', label: 'Pump' },
              { id: 'DUMP', label: 'Dump' },
              { id: 'FAST', label: 'Fast' },
            ] as const).map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={radarFilter === f.id}
                onClick={() => setRadarFilter(f.id)}
                className={`px-1.5 py-0.5 rounded-chip border text-[10px] font-medium cursor-pointer whitespace-nowrap transition-colors ${
                  radarFilter === f.id
                    ? f.id === 'PUMP'
                      ? 'bg-ok-soft border-ok text-ok'
                      : f.id === 'DUMP'
                        ? 'bg-bad-soft border-bad text-bad'
                        : f.id === 'FAST'
                          ? 'bg-accent-soft border-accent text-accent'
                          : 'bg-cool-soft border-cool text-cool'
                    : 'border-transparent text-muted hover:text-ink hover:bg-paper-3'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
          <span className="measured text-[10px] text-muted shrink-0">
            {groupedRadarAlerts.length}
          </span>
        </div>
      ) : (
        <div className="p-2 border-b border-rule space-y-1.5 shrink-0">
          <form onSubmit={submit} className="flex items-center gap-1" noValidate>
            <div className="relative flex-1 min-w-0">
              <Search size={13} aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
              <input
                ref={inputRef}
                aria-label="Buscar símbolo"
                aria-invalid={inputError ? true : undefined}
                value={input}
                onChange={(event) => {
                  setInput(event.target.value.toUpperCase());
                  setInputError(null);
                }}
                className="console-input measured pl-7 pr-2 h-8 text-xs w-full"
                placeholder="Buscar par (/)"
                autoComplete="off"
              />
            </div>
            <button type="submit" className="btn-quiet min-h-8 px-2 text-xs">Abrir</button>
          </form>

          {viewMode === 'list' && (
            <div className="flex items-center gap-1 flex-wrap text-[11px]">
              {lists.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  aria-pressed={l.id === activeList.id}
                  onClick={() => setActiveListId(l.id)}
                  className={`px-2 py-0.5 rounded-chip border cursor-pointer ${
                    l.id === activeList.id
                      ? 'bg-cool-soft border-cool text-cool'
                      : 'border-rule bg-paper-3 text-muted hover:text-ink'
                  }`}
                >
                  {l.name}
                </button>
              ))}
              {creatingList ? (
                <div className="flex items-center gap-1 w-full pt-1">
                  <input
                    aria-label="Nombre de nueva lista"
                    value={newListName}
                    onChange={(e) => setNewListName(e.target.value)}
                    placeholder="Nombre lista"
                    className="console-input h-7 px-2 text-xs flex-1"
                  />
                  <button type="button" className="btn-quiet min-h-7 px-2 text-[11px]" onClick={createList}>Crear</button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setCreatingList(true)}
                  aria-label="Crear lista personalizada"
                  className="px-1.5 py-0.5 rounded-chip border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer inline-flex items-center gap-0.5"
                >
                  <Plus size={11} aria-hidden="true" /> Lista
                </button>
              )}
            </div>
          )}

          {inputError && <p role="alert" className="text-[11px] text-bad">{inputError}</p>}

          {suggestions.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5" aria-label="Sugerencias de símbolos">
              {suggestions.map((item) => (
                <button
                  type="button"
                  key={item.symbol}
                  onClick={() => choose(item.symbol)}
                  className="btn-quiet min-h-6 px-2 py-0.5 text-[11px] measured"
                >
                  {item.symbol}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* BODY SCROLL */}
      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-rule" role="listbox" aria-label="Acceso rápido a símbolos">
        {viewMode === 'radar' ? (
          groupedRadarAlerts.length === 0 ? (
            <p className="p-3 text-xs text-muted">
              {radarAlerts.length === 0
                ? 'Sin alertas activas del escáner de volatilidad. El radar reutiliza el escaneo del motor.'
                : 'Sin alertas que coincidan con este filtro.'}
            </p>
          ) : (
            groupedRadarAlerts.slice(0, 50).map(({ alert, count }) => {
              const { label, isPump, isFast } = formatAlertBadge(alert.alert_type);
              const magnitude = Math.min(100, Math.max(10, Math.abs(alert.var_30m ?? alert.var_2m ?? 0) * 8));
              const volText = formatCompactVol(alert.quote_volume);
              const timeText = formatAlertTime(alert);
              const selected = alert.symbol === symbol;

              return (
                <button
                  key={alert.symbol}
                  type="button"
                  data-symbol={alert.symbol}
                  aria-pressed={selected}
                  onClick={() => onApplySymbol(alert.symbol)}
                  title={`${alert.symbol} · ${alert.alert_type}${count > 1 ? ` · ${count} alertas agrupadas` : ''} · Franja ${alert.vet_bucket}`}
                  className={`w-full px-2.5 py-2 text-left flex flex-col gap-1 cursor-pointer border-l-2 transition-colors ${
                    selected
                      ? 'bg-cool-soft/60 border-l-cool'
                      : isPump
                        ? 'bg-paper-2 border-l-ok/40 hover:bg-ok-soft/40'
                        : 'bg-paper-2 border-l-bad/40 hover:bg-bad-soft/40'
                  }`}
                >
                  {/* Fila 1: Símbolo, contador si está agrupado y precio */}
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="measured text-xs font-medium text-ink truncate whitespace-nowrap">
                        {alert.symbol}
                      </span>
                      {count > 1 && (
                        <span
                          className="measured text-[10px] leading-none px-1 py-[2px] rounded-chip bg-paper-3 border border-rule text-muted shrink-0"
                          title={`${count} alertas para ${alert.symbol}`}
                        >
                          ×{count}
                        </span>
                      )}
                    </div>
                    <span className="measured text-xs font-medium text-ink shrink-0">
                      {formatQuotePrice(alert.price)}
                    </span>
                  </div>

                  {/* Fila 2: Badge semántico + hora compacta */}
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-[1px] rounded-chip border text-[10px] font-medium leading-tight whitespace-nowrap ${
                        isPump
                          ? 'bg-ok-soft border-ok/60 text-ok'
                          : 'bg-bad-soft border-bad/60 text-bad'
                      }`}
                    >
                      {isFast ? (
                        <Zap size={9} aria-hidden="true" className="shrink-0" />
                      ) : isPump ? (
                        <TrendingUp size={9} aria-hidden="true" className="shrink-0" />
                      ) : (
                        <TrendingDown size={9} aria-hidden="true" className="shrink-0" />
                      )}
                      {label}
                    </span>
                    <span className="measured text-[10px] text-muted shrink-0 whitespace-nowrap">
                      {timeText}
                    </span>
                  </div>

                  {/* Fila 3: Variaciones 30m / 2m y volumen 24h */}
                  <div className="flex items-center justify-between gap-1.5 text-[10px] min-w-0">
                    <div className="flex items-center gap-2 min-w-0 truncate">
                      {alert.var_30m != null && (
                        <span className="whitespace-nowrap text-muted">
                          30m{' '}
                          <span className={`measured font-medium ${alert.var_30m >= 0 ? 'text-ok' : 'text-bad'}`}>
                            {alert.var_30m >= 0 ? '+' : ''}{alert.var_30m.toFixed(2)}%
                          </span>
                        </span>
                      )}
                      {alert.var_2m != null && (
                        <span className="whitespace-nowrap text-muted">
                          2m{' '}
                          <span className={`measured font-medium ${alert.var_2m >= 0 ? 'text-ok' : 'text-bad'}`}>
                            {alert.var_2m >= 0 ? '+' : ''}{alert.var_2m.toFixed(2)}%
                          </span>
                        </span>
                      )}
                    </div>
                    {volText && (
                      <span className="measured text-[10px] text-muted shrink-0 whitespace-nowrap">
                        {volText}
                      </span>
                    )}
                  </div>

                  {/* Barra de magnitud */}
                  <div className="h-[2px] w-full bg-paper-3 rounded-full overflow-hidden mt-0.5">
                    <div
                      className={`h-full rounded-full ${isPump ? 'bg-ok/80' : 'bg-bad/80'}`}
                      style={{ width: `${magnitude}%` }}
                    />
                  </div>
                </button>
              );
            })
          )
        ) : displayedSymbols.length === 0 ? (
          <p className="p-3 text-xs text-muted">Sin pares en esta vista.</p>
        ) : (
          displayedSymbols.map((item, idx) => {
            const quote = quotesState.quotes[item];
            const fresh = !quotesState.error && quoteIsFresh(quote, clock);
            const quoteAge = quoteAgeSeconds(quote, clock);
            const posInfo = verifiedTelemetry ? positionMap.get(item) : undefined;
            const isFav = favorites.includes(item);
            const priceText = fresh && quote ? formatQuotePrice(quote.price) : '—';
            const ageText = fresh && quoteAge !== null ? `${quoteAge} s`
              : quote || quotesState.missing.includes(item) ? 'sin verificar' : 'sin datos';
            const selected = item === symbol;

            return (
              <div
                key={item}
                className={`px-2 py-2 flex items-center gap-1.5 border-l-2 transition-colors ${
                  selected ? 'bg-cool-soft/50 border-l-cool' : 'bg-paper-2 border-l-transparent hover:bg-paper'
                }`}
              >
                <button
                  type="button"
                  aria-label={isFav ? `Quitar ${item} de favoritos` : `Marcar ${item} como favorito`}
                  aria-pressed={isFav}
                  onClick={() => toggleFavorite(item)}
                  className={`p-1 rounded-chip cursor-pointer shrink-0 ${isFav ? 'text-accent' : 'text-muted hover:text-ink'}`}
                >
                  <Star size={12} fill={isFav ? 'currentColor' : 'none'} aria-hidden="true" />
                </button>

                <button
                  type="button"
                  data-symbol={item}
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    setInputError(null);
                    onApplySymbol(item);
                  }}
                  className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="measured text-xs font-medium text-ink truncate">{item}</span>
                      {posInfo && <span className={`chip ${posInfo.tone}`}>{posInfo.label}</span>}
                    </div>
                    <div className="text-[11px] text-muted truncate">
                      {posInfo ? (
                        <span className={`measured ${posInfo.pnl > 0 ? 'text-ok' : posInfo.pnl < 0 ? 'text-bad' : ''}`}>
                          PnL {posInfo.pnl >= 0 ? '+' : ''}{amount(posInfo.pnl, 2)}
                        </span>
                      ) : (
                        <span className={fresh ? 'text-muted' : 'text-accent'}>{ageText}</span>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`measured text-xs ${fresh ? 'text-ink' : 'text-muted'}`}>{priceText}</div>
                    {posInfo && <div className="measured text-[10px] text-muted">{ageText}</div>}
                  </div>
                </button>

                <div className="flex flex-col shrink-0">
                  <button
                    type="button"
                    disabled={idx === 0}
                    aria-label={`Subir ${item}`}
                    onClick={() => moveSymbol(item, -1)}
                    className="p-0.5 text-muted hover:text-ink disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowUp size={10} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === displayedSymbols.length - 1}
                    aria-label={`Bajar ${item}`}
                    onClick={() => moveSymbol(item, 1)}
                    className="p-0.5 text-muted hover:text-ink disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowDown size={10} aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* FOOTER */}
      <div className="px-2.5 py-1.5 border-t border-rule bg-paper-3 text-[11px] text-muted shrink-0 space-y-0.5">
        <p className="truncate">
          {quotesState.error
            ? 'Cotizaciones del mercado sin verificar. Entrada bloqueada.'
            : `${anyFreshQuote ? 'Cotizaciones verificadas' : quotesState.loading ? 'Consultando cotizaciones…' : 'Cotizaciones sin confirmar'}${quoteAsOfAge !== null ? ` · ${quoteAsOfAge} s` : ''}`}
        </p>
        <p className="truncate">
          {catalog ? `${catalog.length} pares USDT` : catalogError ? 'Catálogo sin verificar' : 'Cargando catálogo…'}
          {' · '}Sin lectura: <span className="measured">—</span>
        </p>
      </div>
    </section>
  );
}
